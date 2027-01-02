import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Hocuspocus } from '@hocuspocus/server';
import {
  ACP_LAUNCH_FAILURE_LOG,
  currentDesktopProduct,
  followedAgentId,
  OK_HOSTED_AGENT_ENV,
  openKnowledgeSkillTextFor,
  threadAgentSessionId,
} from '@inkeep/openknowledge-core';
import type {
  AttachmentPart,
  ThreadEvent,
  ThreadInfo,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  permissionRequestExpired,
  THREAD_REOPEN_OP_TIMEOUT_MS,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { describe, expect, onTestFinished, type TestContext, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  executableFacts,
  findExecutable,
  hasUvx,
  pid1Reaps,
} from '../../../../test-support/capabilities.test-helper.ts';
import codexFixture from '../../../../test-support/fixtures/codex-legacy-warning-envelopes.json' with {
  type: 'json',
};
import { toBroadcasterKey } from '../agent-id.ts';
import type { AgentPresenceBroadcaster } from '../agent-presence.ts';
import { AgentSessionManager } from '../agent-sessions.ts';
import * as bundledSkills from '../build-skill-zip.ts';
import { resolveBundledSkillDir } from '../build-skill-zip.ts';
import type { LocalApiDispatch } from '../http/local-api-dispatch.ts';
import { resolveActor } from '../identity/resolve-actor.ts';
import type { PinoLogger } from '../logger.ts';
import { MCP_SESSION_ID_HEADER } from '../mcp/agent-identity.ts';
import { brainCaller } from '../mcp/brain/shared/caller.ts';
import { callerPresenceKey } from '../mcp/brain/shared/presence.ts';
import { isProcessAlive } from '../process-alive.ts';
import { sleepSyncMs } from '../sleep-sync.ts';
import { logsCurrentPath } from '../telemetry-file-sink.ts';
import { RUNTIME_VERSION } from '../version-constants.ts';
import { withLocalAcquisitionRegistry } from './acquisition-contract.test-helper.ts';
import { isWithin } from './archive.ts';
import * as projectSkillStaging from './brain-skill-staging.ts';
import { BRAIN_SKILL_ENTRY, brainSkillStageDir } from './brain-skill-staging.ts';
import { acpCatalogBody } from './catalog-response.ts';
import {
  type HeldInstallRegistry,
  withHeldInstallRegistry,
} from './held-install-registry.test-helper.ts';
import { agentSpawnPath, resetAcquisitionCache, terminateAgentTree } from './launch.ts';
import { isAcpLaunchFailureReason } from './launch-failure-log.ts';
import { LaunchPreparation } from './launch-preparation.ts';
import type { OpenSpan, OpenStep, SettledOpen } from './open-timeline.ts';
import {
  installNodeFixture,
  native,
  npmCli,
  probedDescriptors,
  registryPackage,
  withAcquisitionHome,
  writeExecutable,
  writeRecordingNpm,
} from './package-acquisition.test-helper.ts';
import { AcpRegistry, type RegistryAgent, registryPlatformKey } from './registry.ts';
import { AcpTerminalSet } from './terminals.ts';
import {
  cleanUpAfterEachTest,
  fileSinkLogger,
  internals,
  log,
  makeManager,
  RESUMABLE_AGENT_SOURCE,
  realNow,
  runOneTurn,
  setup,
  testDeadline,
  tmp,
  waitUntil,
  writeRequestingAgentEntry,
  writeRequestingAgentScript,
  writeResumableAgentEntry,
} from './thread-manager.test-helper.ts';
import {
  ACP_ENVIRONMENT_NOTE,
  type AcpThreadManager,
  type AcpThreadManagerOptions,
  buildEnvironmentNote,
  confineToContentDir,
  MAX_QUEUED_PROMPTS,
} from './thread-manager.ts';
import { type PersistedThreadMeta, ThreadPersistenceStore } from './thread-persistence.ts';
import {
  AFTER_UPDATE_CHECK_NOTE,
  AFTER_UPDATE_NOTE,
  type UpdateHoldClock,
  type UpdateHoldSignal,
} from './update-hold.ts';

cleanUpAfterEachTest();

const BLOCKING_CONSENT_BUDGET_MS = Math.floor(THREAD_REOPEN_OP_TIMEOUT_MS / 2);

const EXAMPLE_AGENT = fileURLToPath(
  new URL('examples/agent.js', import.meta.resolve('@agentclientprotocol/sdk-example')),
);

function stagedSkillPath(localDir: string): string {
  return join(brainSkillStageDir(localDir), BRAIN_SKILL_ENTRY);
}

function stagedSkillNote(localDir: string): string {
  return buildEnvironmentNote({ skillPath: stagedSkillPath(localDir) });
}

describe('package acquisition failure projection', () => {
  test.for(['npx', 'uvx'] as const)(
    '%s start and retry retain actionable native refusal and clean up',
    { timeout: 90_000 },
    async (runtime, ctx) => {
      ctx.skip(
        runtime === 'uvx' && !findExecutable('uvx', agentSpawnPath(), executableFacts),
        'uvx must be available to exercise its native acquisition refusal',
      );
      await withLocalAcquisitionRegistry(async (home) => {
        process.env.npm_config_before = '1970-01-01';
        process.env.UV_EXCLUDE_NEWER = '1970-01-01';
        const localDir = tmp();
        const agent = registryPackage(
          runtime === 'npx' ? 'is-number@7.0.0' : 'ruff@0.16.7',
          runtime,
        );
        const registry = new AcpRegistry({
          localDir,
          log,
          fetchImpl: async () => new Response(JSON.stringify({ agents: [agent] })),
        });
        const manager = makeManager(home, localDir, { registry });
        const events: ThreadEvent[] = [];
        const info = await manager.createThread({ agent: { source: 'registry', id: agent.id } });
        await manager.subscribe(info.threadId, 0, (frame) => {
          if (frame.op === 'event') events.push(frame.event);
          else if (frame.op === 'events') events.push(...frame.events);
        });
        try {
          for (const attempt of ['start', 'retry']) {
            if (attempt === 'retry') {
              const previous = events.filter(
                (event) => event.kind === 'status' && event.status === 'error',
              ).length;
              await manager.retryThread(info.threadId).catch(() => {});
              await expect
                .poll(
                  () =>
                    events.filter((event) => event.kind === 'status' && event.status === 'error')
                      .length,
                  { timeout: 5000 },
                )
                .toBeGreaterThan(previous);
            }
            await expect
              .poll(() => manager.getInfo(info.threadId)?.status, { timeout: 20_000 })
              .toBe('error');
            await expect
              .poll(() => internals(manager).child(info.threadId), { timeout: 5000 })
              .toBeNull();
            await expect
              .poll(
                () => events.some((event) => event.kind === 'status' && event.status === 'error'),
                { timeout: 5000 },
              )
              .toBe(true);
            const failure = events
              .filter((event) => event.kind === 'status' && event.status === 'error')
              .at(-1);
            expect.soft(failure, attempt).toMatchObject({
              failure: {
                reason: 'connect',
                installReason: 'release-too-new',
                agentMessage: expect.stringMatching(/release|policy|allowed|available/i),
                machineDetail: expect.stringMatching(
                  runtime === 'npx' ? /ETARGET|ENOVERSIONS/ : /exclude-newer|No solution found/,
                ),
              },
            });
            expect.soft(internals(manager).pendingPermissionCount(info.threadId)).toBe(0);
            if (failure?.kind === 'status')
              expect.soft(failure.failure?.machineDetail?.length ?? 0).toBeLessThan(20_000);
            if (failure?.kind === 'status')
              expect
                .soft(failure.failure?.machineDetail)
                .toContain(
                  runtime === 'npx' ? 'A complete log of this run' : 'to override the cutoff',
                );
          }
        } finally {
          await manager.destroy();
        }
      });
    },
  );

  test.for(['npx', 'uvx'] as const)(
    '%s resume exposes typed install-failed after real native acquisition refusal',
    { timeout: 90_000 },
    async (runtime, ctx) => {
      ctx.skip(
        runtime === 'uvx' && !hasUvx,
        'uvx must be available to exercise its native acquisition refusal',
      );
      await withLocalAcquisitionRegistry(async (home) => {
        const realNpx = npmCli('npx');
        const realNpm = npmCli('npm');
        const localDir = tmp();
        writeResumableAgentEntry(localDir, 'resume-bootstrap', { FAKE_CAPS: 'resume,load' });
        const bin = join(home, 'bin');
        mkdirSync(bin);
        installNodeFixture(bin);
        const npx = join(bin, 'npx');
        writeExecutable(
          npx,
          `if(process.argv.includes('--version')) process.stdout.write('11.17.0\\n');
        else import(${JSON.stringify(pathToFileURL(join(localDir, 'resume-bootstrap.mjs')).href)});`,
        );
        writeExecutable(
          join(bin, 'npm'),
          `const r=require('node:child_process').spawnSync(${JSON.stringify(process.execPath)}, [${JSON.stringify(realNpm)}, ...process.argv.slice(2)], {stdio:'inherit',env:process.env}); process.exit(r.status ?? 1);`,
        );
        const env = {
          PATH: [bin, process.env.PATH ?? ''].join(delimiter),
          FAKE_CAPS: 'resume,load',
        };
        let agent = registryPackage('fixture-bootstrap', 'npx', env);
        agent.distribution.npx = { package: 'fixture-bootstrap', env };
        const registry = new AcpRegistry({
          localDir,
          log,
          ttlMs: 0,
          fetchImpl: async () => new Response(JSON.stringify({ agents: [agent] })),
        });
        const manager = makeManager(home, localDir, { registry });
        await manager.init();
        try {
          const info = await manager.createThread({ agent: { source: 'registry', id: agent.id } });
          await expect
            .poll(() => manager.getInfo(info.threadId)?.status, { timeout: 15_000 })
            .toBe('ready');
          manager.sendPrompt(info.threadId, 'retain this fixture session');
          await expect
            .poll(() => manager.getInfo(info.threadId)?.status, { timeout: 15_000 })
            .toBe('ready');
          await manager.closeThread(info.threadId);
          agent = registryPackage(
            runtime === 'npx' ? 'is-number@7.0.0' : 'ruff@0.16.7',
            runtime,
            env,
          );
          process.env.npm_config_before = '1970-01-01';
          process.env.UV_EXCLUDE_NEWER = '1970-01-01';
          writeExecutable(
            npx,
            `const r=require('node:child_process').spawnSync(${JSON.stringify(process.execPath)}, [${JSON.stringify(realNpx)}, ...process.argv.slice(2)], {stdio:'inherit',env:process.env}); process.exit(r.status ?? 1);`,
          );
          await expect(manager.resumeThread(info.threadId)).rejects.toMatchObject({
            code: 'install-failed',
            installReason: 'release-too-new',
            message: expect.stringMatching(/release-date policy/),
          });
          expect(manager.getInfo(info.threadId)?.archived).toBe(true);
          expect(internals(manager).child(info.threadId)).toBeNull();
          const replay: ThreadEvent[] = [];
          await manager.subscribe(info.threadId, 0, (frame) => {
            if (frame.op === 'event') replay.push(frame.event);
            else if (frame.op === 'events') replay.push(...frame.events);
          });
          expect(replay.filter((event) => event.kind === 'status').at(-1)).toMatchObject({
            status: 'exited',
            failure: {
              reason: 'connect',
              installReason: 'release-too-new',
              agentMessage: expect.stringMatching(/release-date policy/),
              machineDetail: expect.stringMatching(
                runtime === 'npx' ? /ETARGET|ENOVERSIONS/ : /exclude-newer|No solution found/,
              ),
            },
          });
        } finally {
          await manager.destroy();
        }
      });
    },
  );

  test('a ceiling-sized acquisition primary preserves its headline and a distinct stderr tail', async (ctx) => {
    ctx.skip(!hasUvx, 'uvx must be available to exercise its native acquisition refusal');
    await withLocalAcquisitionRegistry(async (home) => {
      const localDir = tmp();
      const bin = join(home, 'bin');
      mkdirSync(bin);
      installNodeFixture(bin);
      const originalPath = process.env.PATH;
      writeExecutable(
        join(bin, 'uvx'),
        `
        const args = process.argv.slice(2);
        const result = require('node:child_process').spawnSync('uvx', args, {
          encoding: 'utf8', env: { ...process.env, PATH: ${JSON.stringify(originalPath)} },
        });
        if (args.length === 1 && args[0] === '--version') {
          process.stdout.write(result.stdout);
        } else {
          const headline = 'PRIMARY-HEAD ' + result.stderr.replace(/\\n/g, ' ');
          process.stderr.write('TAIL-ONLY: registry endpoint\\n' + headline.padEnd(15999, 'x') + '\\n');
        }
        process.exit(result.status ?? 1);
      `,
      );
      const env = {
        PATH: [bin, originalPath ?? ''].join(delimiter),
        UV_EXCLUDE_NEWER: '1970-01-01',
      };
      const agent = registryPackage('ruff@0.16.7', 'uvx', env);
      const registry = new AcpRegistry({
        localDir,
        log,
        fetchImpl: async () => new Response(JSON.stringify({ agents: [agent] })),
      });
      const manager = makeManager(home, localDir, { registry });
      const info = await manager.createThread({ agent: { source: 'registry', id: agent.id } });
      const statuses: StatusEvent[] = [];
      await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
      await waitUntil(
        () => statuses.some((event) => event.failure?.reason === 'connect'),
        15_000,
        'acquisition failure',
      );
      const detail = statuses.find((event) => event.failure?.reason === 'connect')?.failure
        ?.machineDetail;
      expect(detail).toMatch(/^PRIMARY-HEAD /);
      expect(detail).toContain('No solution found');
      expect(detail).toContain('TAIL-ONLY: registry endpoint');
      expect(detail?.length).toBeLessThanOrEqual(16_000);
    });
  }, 30_000);

  test('compatibility control: ordinary ACP closure is not described as a package policy refusal', async () => {
    const localDir = tmp();
    const command = join(localDir, 'ordinary-close.cjs');
    writeFileSync(
      command,
      "process.stderr.write('ordinary ACP fixture closure https://alice:fixture-secret@registry.example.test/pkg Authorization: Bearer fixture-token');process.exit(1);",
    );
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        { id: 'ordinary', name: 'Ordinary', command: process.execPath, args: [command] },
      ]),
    );
    const manager = makeManager(tmp(), localDir);
    const events: ThreadEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'ordinary' } });
    await manager.subscribe(info.threadId, 0, (frame) => {
      if (frame.op === 'event') events.push(frame.event);
      else if (frame.op === 'events') events.push(...frame.events);
    });
    await expect
      .poll(() => manager.getInfo(info.threadId)?.status, { timeout: 10_000 })
      .toBe('error');
    await expect
      .poll(() => events.some((event) => event.kind === 'status' && event.status === 'error'), {
        timeout: 5000,
      })
      .toBe(true);
    const failure = events
      .filter((event) => event.kind === 'status' && event.status === 'error')
      .at(-1);
    expect(failure).toMatchObject({
      failure: { reason: 'connect', agentMessage: expect.stringContaining('initialize failed') },
    });
    expect(JSON.stringify(failure)).not.toMatch(
      /release-date policy|cooldown|fixture-secret|fixture-token/,
    );
  });
});

function writeExampleAgentEntry(localDir: string): void {
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([
      { id: 'example', name: 'Example Agent', command: 'node', args: [EXAMPLE_AGENT] },
    ]),
  );
}

async function statusesOf(manager: AcpThreadManager, threadId: string): Promise<string[]> {
  const statuses: string[] = [];
  await manager.subscribe(threadId, 0, (frame) => {
    const events = frame.op === 'event' ? [frame.event] : frame.op === 'events' ? frame.events : [];
    for (const event of events) if (event.kind === 'status') statuses.push(event.status);
  });
  return statuses;
}

describe('AcpThreadManager (real subprocess)', () => {
  test('runs a full turn against the SDK example agent, permission round-trip included', async () => {
    expect(existsSync(EXAMPLE_AGENT)).toBe(true);
    const contentDir = tmp();
    const localDir = tmp();
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        { id: 'example', name: 'Example Agent', command: 'node', args: [EXAMPLE_AGENT] },
      ]),
    );
    const manager = makeManager(contentDir, localDir);

    const events: Array<{ seq: number; event: ThreadEvent }> = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'example' } });
    expect(info.status).toBe('spawning');
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') events.push({ seq: frame.seq, event: frame.event });
      if (frame.op === 'events') {
        for (const [i, event] of frame.events.entries()) {
          events.push({ seq: frame.fromSeq + i, event });
        }
      }
    });

    const waitFor = async (pred: () => boolean, ms: number): Promise<void> => {
      const deadline = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > deadline) {
          throw new Error(
            `timed out; events so far: ${JSON.stringify(events.map((e) => e.event.kind))}`,
          );
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    };

    await waitFor(
      () => events.some((e) => e.event.kind === 'status' && e.event.status === 'ready'),
      15_000,
    );

    const askedAt = manager.getInfo(info.threadId)?.lastActivityAt ?? Number.NaN;
    manager.sendPrompt(info.threadId, 'Improve my project please');

    await waitFor(() => events.some((e) => e.event.kind === 'permission_request'), 20_000);
    const request = events.find((e) => e.event.kind === 'permission_request')?.event;
    if (request?.kind !== 'permission_request') throw new Error('unreachable');
    expect(request.options.map((o) => o.optionId)).toContain('allow');

    manager.respondPermission(info.threadId, request.requestId, {
      kind: 'selected',
      optionId: 'allow',
    });

    await waitFor(() => events.some((e) => e.event.kind === 'turn_ended'), 20_000);
    const turnEnd = events.find((e) => e.event.kind === 'turn_ended')?.event;
    if (turnEnd?.kind !== 'turn_ended') throw new Error('unreachable');
    expect(turnEnd.stopReason).toBe('end_turn');
    expect(manager.listThreads()[0]?.lastActivityAt).toBeGreaterThan(askedAt);

    expect(events.some((e) => e.event.kind === 'session_update')).toBe(true);
    const seqs = events.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);

    const replayed: number[] = [];
    await manager.subscribe(info.threadId, 0, (frame) => {
      if (frame.op === 'event') replayed.push(frame.seq);
      if (frame.op === 'events') {
        for (let i = 0; i < frame.events.length; i++) {
          replayed.push(frame.fromSeq + i);
        }
      }
    });
    expect(replayed.length).toBeGreaterThanOrEqual(events.length);

    await manager.closeThread(info.threadId);
    expect(manager.listThreads().filter((t) => t.archived !== true)).toHaveLength(0);
    expect(manager.listThreads()[0]?.archived).toBe(true);
  }, 45_000);

  test('closeThread kills a SIGTERM-ignoring agent tree before resolving', async (ctx) => {
    ctx.skip(!pid1Reaps, 'PID 1 must reap the orphans this test waits on');
    const contentDir = tmp();
    const localDir = tmp();
    const kidPidFile = join(localDir, 'kid.pid');
    const rootPidFile = join(localDir, 'root.pid');
    const agentPath = join(localDir, 'stubborn-agent.mjs');
    writeFileSync(
      agentPath,
      [
        "import { spawn } from 'node:child_process';",
        "import { renameSync, writeFileSync } from 'node:fs';",
        "process.on('SIGTERM', () => {});",
        'const kid = spawn(process.execPath, [',
        "  '-e',",
        '  "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);",',
        "], { stdio: 'ignore' });",
        "const pendingPidFile = process.env.KID_PID_FILE + '.pending';",
        'writeFileSync(process.env.ROOT_PID_FILE, String(process.pid));',
        'writeFileSync(pendingPidFile, String(kid.pid));',
        'renameSync(pendingPidFile, process.env.KID_PID_FILE);',
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        {
          id: 'stubborn',
          name: 'Stubborn Agent',
          command: 'node',
          args: [agentPath],
          env: { KID_PID_FILE: kidPidFile, ROOT_PID_FILE: rootPidFile },
        },
      ]),
    );
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'stubborn' } });

    const deadline = Date.now() + 5_000;
    while (!existsSync(kidPidFile)) {
      if (Date.now() > deadline) throw new Error('agent tree never spawned');
      await new Promise((r) => setTimeout(r, 25));
    }
    const kidPid = Number(readFileSync(kidPidFile, 'utf8'));
    expect(kidPid).toBeGreaterThan(0);
    const rootPid = Number(readFileSync(rootPidFile, 'utf8'));
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(rootPid).toBeGreaterThan(0);
    expect(isAlive(rootPid)).toBe(true);
    expect(isAlive(kidPid)).toBe(true);

    await manager.closeThread(info.threadId, { killGraceMs: 250 });

    expect(isAlive(rootPid)).toBe(false);
    const kidDeadline = Date.now() + 2_000;
    while (isAlive(kidPid)) {
      if (Date.now() > kidDeadline) throw new Error('grandchild survived closeThread');
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(manager.listThreads().filter((t) => t.archived !== true)).toHaveLength(0);
  }, 15_000);

  test('unwatched turn backstop: cancel stage ends a zero-subscriber turn', async () => {
    const localDir = tmp();
    writeExampleAgentEntry(localDir);
    const manager = makeManager(tmp(), localDir, {
      unwatchedTurnCancelMs: 1,
      unwatchedTurnKillMs: 10 * 60 * 1000,
    });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'example' } });
    const { sweep, pendingPermissionCount, turnActive } = internals(manager);

    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      15_000,
      'agent ready',
    );
    manager.sendPrompt(info.threadId, 'Improve my project please');
    await waitUntil(
      () => pendingPermissionCount(info.threadId) > 0,
      20_000,
      'pending permission request',
    );

    sweep();

    await waitUntil(() => !turnActive(info.threadId), 10_000, 'turn cancelled');
    expect(manager.getInfo(info.threadId)?.status).toBe('ready');
    expect(manager.listThreads()).toHaveLength(1);
  }, 45_000);

  test('unwatched turn backstop: kill stage force-closes when past the kill threshold', async () => {
    const localDir = tmp();
    writeExampleAgentEntry(localDir);
    const manager = makeManager(tmp(), localDir, {
      unwatchedTurnCancelMs: 1,
      unwatchedTurnKillMs: 1,
    });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'example' } });
    const { sweep } = internals(manager);

    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      15_000,
      'agent ready',
    );
    manager.sendPrompt(info.threadId, 'Improve my project please');

    sweep();

    await waitUntil(
      () => manager.listThreads().filter((t) => t.archived !== true).length === 0,
      10_000,
      'thread force-closed',
    );
    expect(manager.listThreads().filter((t) => t.archived !== true)).toEqual([]);
    const events: ThreadEvent[] = [];
    await manager.subscribe(info.threadId, 0, (frame) => {
      if (frame.op === 'events') events.push(...frame.events);
    });
    expect(events.filter((event) => event.kind === 'turn_ended')).toEqual([
      expect.objectContaining({ stopReason: 'cancelled', unwatchedMs: 1 }),
    ]);
  }, 45_000);

  test('unknown agents and capacity are refused cleanly', async () => {
    const manager = makeManager(tmp(), tmp());
    await expect(manager.createThread({ agent: { source: 'custom', id: 'nope' } })).rejects.toThrow(
      'This agent is no longer available.',
    );
    await expect(
      manager.createThread({ agent: { source: 'registry', id: 'ghost' } }),
    ).rejects.toThrow('agent registry unavailable');

    const emptyCatalogRegistry = new AcpRegistry({
      localDir: tmp(),
      log,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ agents: [] }), { status: 200 })) as typeof fetch,
    });
    const manager2 = makeManager(tmp(), tmp(), { registry: emptyCatalogRegistry });
    await expect(
      manager2.createThread({ agent: { source: 'registry', id: 'ghost' } }),
    ).rejects.toThrow('not in the registry');
  });

  test('a new chat right after an offline failure asks the registry again; the agent list does not', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let online = false;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      if (!online) throw new Error('offline test');
      return new Response(JSON.stringify({ agents: [] }), { status: 200 });
    });
    const registry = new AcpRegistry({ localDir: tmp(), log, fetchImpl });
    const manager = makeManager(tmp(), tmp(), { registry });
    const listAgents = () =>
      acpCatalogBody({ acpRegistry: registry, acpHarnessAvailability: async () => ({}) });
    const startChat = () => manager.createThread({ agent: { source: 'registry', id: 'ghost' } });

    await expect(startChat()).rejects.toThrow('offline test');
    await expect(listAgents()).rejects.toThrow('offline test');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    online = true;
    await expect(startChat()).rejects.toThrow('not in the registry');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  async function startFailureIn(cwd: string): Promise<string | undefined> {
    const localDir = tmp();
    writeExampleAgentEntry(localDir);
    const manager = makeManager(tmp(), localDir, { onThreadCreate: () => cwd });
    const { threadId } = await manager.createThread({ agent: { source: 'custom', id: 'example' } });
    await waitUntil(() => manager.getInfo(threadId)?.status === 'error', 15_000, 'start failure');
    const details: (string | undefined)[] = [];
    await manager.subscribe(threadId, 0, (frame) => {
      const events =
        frame.op === 'event' ? [frame.event] : frame.op === 'events' ? frame.events : [];
      for (const event of events)
        if (event.kind === 'status' && event.status === 'error') details.push(event.detail);
    });
    return details.at(-1);
  }

  test('an agent whose folder is a file fails saying the path is not a folder', async () => {
    const cwd = join(tmp(), 'Handbook');
    writeFileSync(cwd, '');
    const detail = await startFailureIn(cwd);
    expect(detail).toBe(`agent failed to start: ${cwd} is not a folder`);
  }, 30_000);

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an agent whose folder cannot be searched fails naming the folder and the error code',
    async () => {
      const locked = join(tmp(), 'locked');
      mkdirSync(locked);
      const cwd = join(locked, 'Handbook');
      mkdirSync(cwd);
      chmodSync(locked, 0o000);
      try {
        const detail = await startFailureIn(cwd);
        expect(detail).toBe(
          `agent failed to start: the folder ${cwd} could not be opened (EACCES)`,
        );
      } finally {
        chmodSync(locked, 0o700);
      }
    },
    30_000,
  );

  test('session config options: advertised at session/new, set round-trips', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const agentPath = join(localDir, 'config-option-agent.mjs');
    writeFileSync(
      agentPath,
      `
let current = 'sonnet';
const configOptions = () => [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: current,
    options: [
      { value: 'sonnet', name: 'Sonnet' },
      { value: 'opus', name: 'Opus' },
    ],
  },
];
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
    const reply = (result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 's1', configOptions: configOptions() });
    } else if (msg.method === 'session/set_config_option') {
      current = msg.params.value;
      reply({ configOptions: configOptions() });
    } else if (msg.method === 'session/prompt') {
      reply({ stopReason: 'end_turn' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
    );
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        { id: 'config-agent', name: 'Config Agent', command: 'node', args: [agentPath] },
      ]),
    );
    const manager = makeManager(contentDir, localDir);

    const info = await manager.createThread({ agent: { source: 'custom', id: 'config-agent' } });
    const waitFor = async (pred: () => boolean, ms: number): Promise<void> => {
      const deadline = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > deadline) {
          throw new Error(`timed out; info: ${JSON.stringify(manager.getInfo(info.threadId))}`);
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    };

    await waitFor(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000);
    const advertised = manager.getInfo(info.threadId)?.configOptions;
    expect(advertised).toHaveLength(1);
    expect(advertised?.[0]).toMatchObject({
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: 'sonnet',
    });
    expect(manager.getInfo(info.threadId)?.promptCapabilities).toEqual({});

    manager.setConfigOption(info.threadId, 'model', 'opus');
    await waitFor(
      () => manager.getInfo(info.threadId)?.configOptions?.[0]?.currentValue === 'opus',
      10_000,
    );

    await manager.closeThread(info.threadId);
  }, 30_000);

  describe('new chat settings', () => {
    const writeSettingsAgent = (
      localDir: string,
      shape: 'config-options' | 'session-modes',
      holdConfigUntil?: string,
    ): string => {
      const agentPath = join(localDir, 'settings-agent.mjs');
      const logPath = join(localDir, 'settings-agent.log');
      writeFileSync(
        agentPath,
        `
import { existsSync, renameSync, writeFileSync } from 'node:fs';
const sessionModes = ${JSON.stringify(shape === 'session-modes')};
const holdConfigUntil = ${JSON.stringify(holdConfigUntil ?? null)};
const logPath = ${JSON.stringify(logPath)};
const pendingLogPath = logPath + '.tmp';
let log = '';
const record = (entry) => {
  log += JSON.stringify(entry) + '\\n';
  writeFileSync(pendingLogPath, log);
  renameSync(pendingLogPath, logPath);
};
let model = 'sonnet';
let mode = 'default';
record({ launch: process.env.CODEX_CONFIG ?? null });
const modes = () => ({
  currentModeId: mode,
  availableModes: [
    { id: 'default', name: 'Default' },
    { id: 'autoEdit', name: 'Auto edit' },
  ],
});
const configOptions = () => [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: model,
    options: [
      { value: 'sonnet', name: 'Sonnet 5.6' },
      { value: 'opus', name: 'Opus 5.6' },
    ],
  },
  ...(sessionModes
    ? []
    : [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: mode,
          options: [
            { value: 'default', name: 'Default' },
            { value: 'plan', name: 'Plan' },
          ],
        },
      ]),
];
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
    const reply = (result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    const refuse = (message) =>
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message } }) + '\\n',
      );
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 's1', configOptions: configOptions(), ...(sessionModes ? { modes: modes() } : {}) });
    } else if (msg.method === 'session/set_config_option') {
      if (msg.params.value === 'kept-out') {
        reply({ configOptions: configOptions() });
        continue;
      }
      if (msg.params.configId === 'model') record({ modelAsked: msg.params.value });
      const option = configOptions().find(({ id }) => id === msg.params.configId);
      if (!option?.options.some(({ value }) => value === msg.params.value)) {
        refuse('unknown value');
        continue;
      }
      const apply = () => {
        if (msg.params.configId === 'model') model = msg.params.value;
        if (msg.params.configId === 'mode') mode = msg.params.value;
        reply({ configOptions: configOptions() });
      };
      if (holdConfigUntil === null) {
        apply();
      } else {
        record({ configHeld: msg.params.configId });
        const held = setInterval(() => {
          if (!existsSync(holdConfigUntil)) return;
          clearInterval(held);
          apply();
        }, 20);
      }
    } else if (msg.method === 'session/set_mode') {
      if (!modes().availableModes.some(({ id }) => id === msg.params.modeId)) {
        refuse('unknown mode');
        continue;
      }
      mode = msg.params.modeId;
      reply({});
    } else if (msg.method === 'session/prompt') {
      record({ promptModel: model, promptMode: mode });
      if (holdConfigUntil !== null) {
        const promptText = msg.params.prompt
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('\\n');
        record({ promptText });
      }
      reply({ stopReason: 'end_turn' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
      );
      writeFileSync(
        join(localDir, 'acp-agents.json'),
        JSON.stringify([
          { id: 'settings-agent', name: 'Settings Agent', command: 'node', args: [agentPath] },
        ]),
      );
      return logPath;
    };

    const agentLog = (logPath: string): Array<Record<string, unknown>> =>
      existsSync(logPath)
        ? readFileSync(logPath, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [];

    const waitUntil = async (pred: () => boolean, describeState: () => unknown): Promise<void> => {
      const deadline = Date.now() + 15_000;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error(`timed out; ${JSON.stringify(describeState())}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };

    const firstPrompt = async (
      manager: AcpThreadManager,
      logPath: string,
      newChatSettings?: Parameters<AcpThreadManager['createThread']>[0]['newChatSettings'],
      agent: Parameters<AcpThreadManager['createThread']>[0]['agent'] = {
        source: 'custom',
        id: 'settings-agent',
      },
    ) => {
      const info = await manager.createThread({
        agent,
        prompt: 'hello',
        ...(newChatSettings === undefined ? {} : { newChatSettings }),
      });
      await waitUntil(
        () => agentLog(logPath).some((entry) => 'promptModel' in entry),
        () => manager.getInfo(info.threadId),
      );
      return {
        threadId: info.threadId,
        prompt: agentLog(logPath).find((entry) => 'promptModel' in entry),
        launch: agentLog(logPath).find((entry) => 'launch' in entry)?.launch,
      };
    };

    const largerWindowAgent: AcpThreadManagerOptions['agentCapabilities'] = (agentId) =>
      agentId !== 'settings-agent'
        ? {}
        : {
            modelCatalog: async () => ({
              reason: null,
              candidates: [
                { value: 'sonnet', contextChoices: [272_000, 872_000] },
                { value: 'opus', contextChoices: [272_000] },
              ] as never,
            }),
            contextWindowLaunchEnv: (env, tokens) => ({
              ...env,
              CODEX_CONFIG: JSON.stringify({ model_context_window: tokens }),
            }),
          };

    test('the first message of a new chat runs on the saved config options', async () => {
      const localDir = tmp();
      const logPath = writeSettingsAgent(localDir, 'config-options');
      const manager = makeManager(tmp(), localDir);

      const run = await firstPrompt(manager, logPath, {
        configOptions: { model: 'opus', mode: 'plan' },
      });

      expect(run.prompt).toEqual({ promptModel: 'opus', promptMode: 'plan' });
      expect(manager.getInfo(run.threadId)?.newChatSettingsStale).toBeUndefined();
      await manager.closeThread(run.threadId);
    }, 30_000);

    for (const change of ['edited', 'held and released'] as const) {
      test(`a follow-up ${change} while saved settings apply is sent after the opening prompt`, async () => {
        const localDir = tmp();
        const settingsApplied = join(localDir, 'settings-applied');
        const logPath = writeSettingsAgent(localDir, 'config-options', settingsApplied);
        const manager = makeManager(tmp(), localDir);
        const info = await manager.createThread({
          agent: { source: 'custom', id: 'settings-agent' },
          prompt: 'opening question',
          newChatSettings: { configOptions: { model: 'opus' } },
        });
        await waitUntil(
          () => agentLog(logPath).some((entry) => 'configHeld' in entry),
          () => manager.getInfo(info.threadId),
        );

        manager.sendPrompt(info.threadId, 'follow-up question');
        const queued = manager.getInfo(info.threadId)?.queue ?? [];
        expect(queued.map((message) => message.content)).toEqual(['follow-up question']);
        const id = queued[0]?.id ?? '';
        if (change === 'edited') {
          manager.editQueued(info.threadId, id, 'edited follow-up');
        } else {
          manager.holdQueued(info.threadId, id, true);
          manager.holdQueued(info.threadId, id, false);
        }
        writeFileSync(settingsApplied, '');

        const prompts = () =>
          agentLog(logPath).flatMap((entry) =>
            typeof entry.promptText === 'string' ? [entry.promptText] : [],
          );
        await waitUntil(
          () => prompts().length === 2,
          () => ({ info: manager.getInfo(info.threadId), prompts: prompts() }),
        );
        expect(prompts()).toEqual([
          expect.stringMatching(/opening question$/),
          expect.stringMatching(change === 'edited' ? /edited follow-up$/ : /follow-up question$/),
        ]);
        await manager.closeThread(info.threadId);
      }, 30_000);
    }

    test('comment-request thread adopts titleHint, updates request body on editQueued, and keeps chat-context intact when another brain initializes on the same globalDir', async () => {
      const globalDir = tmp();
      const brainADir = tmp();
      const brainBDir = tmp();
      const settingsApplied = join(brainADir, 'settings-applied');
      const logPath = writeSettingsAgent(brainADir, 'config-options', settingsApplied);
      const preInitOrphan = join(globalDir, 'chat-context', '0000-pre-init-orphan');
      mkdirSync(preInitOrphan, { recursive: true });
      writeFileSync(join(preInitOrphan, 'ctx-old.md'), 'old');
      const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
      utimesSync(preInitOrphan, twoDaysAgo, twoDaysAgo);
      const managerA = makeManager(tmp(), brainADir, {
        globalDir,
      });
      await managerA.init();
      await waitUntil(
        () => !existsSync(preInitOrphan),
        () => ({ preInitOrphanExists: existsSync(preInitOrphan) }),
      );

      const commentPart: AttachmentPart = {
        kind: 'comment-request',
        name: 'notes/plan.md',
        threadId: 'cmt-1',
        docPath: 'notes/plan.md',
        docTitle: 'plan',
        docLink: null,
        request: { author: 'Alice', body: 'Check $123 budget' },
        earlier: [],
        passage: { kind: 'current', text: 'Line with @/etc/passwd' },
      };
      const info = await managerA.createThread({
        agent: { source: 'custom', id: 'settings-agent' },
        prompt: '',
        titleHint: 'Check $123 budget',
        attachments: [commentPart],
        newChatSettings: { configOptions: { model: 'opus' } },
      });
      await waitUntil(
        () => agentLog(logPath).some((entry) => 'configHeld' in entry),
        () => managerA.getInfo(info.threadId),
      );

      managerA.sendPrompt(info.threadId, '', [commentPart], 'Check $123 budget');
      const queued = managerA.getInfo(info.threadId)?.queue ?? [];
      expect(queued).toHaveLength(1);
      const queuedId = queued[0]?.id ?? '';
      expect(managerA.editQueued(info.threadId, queuedId, 'Updated @/etc/passwd and $123')).toBe(
        true,
      );
      const edited = managerA.getInfo(info.threadId)?.queue?.[0];
      expect(edited).toMatchObject({
        content: '',
        shownAs: 'Updated @/etc/passwd and $123',
        attachments: [
          expect.objectContaining({
            kind: 'comment-request',
            request: { author: 'Alice', body: 'Updated @/etc/passwd and $123' },
          }),
        ],
      });

      await waitUntil(
        () => existsSync(join(globalDir, 'threads', `${info.threadId}.meta.json`)),
        () => managerA.getInfo(info.threadId),
      );
      const contextDir = join(globalDir, 'chat-context', info.threadId);
      mkdirSync(contextDir, { recursive: true });
      const sentinelFile = join(contextDir, 'ctx-keep.md');
      writeFileSync(sentinelFile, 'keep-me');
      const orphanBefore = join(globalDir, 'chat-context', '0000-orphan-old-thread');
      const orphanAfter = join(globalDir, 'chat-context', 'zzzz-orphan-old-thread');
      mkdirSync(orphanBefore, { recursive: true });
      mkdirSync(orphanAfter, { recursive: true });
      writeFileSync(join(orphanBefore, 'ctx-stale.md'), 'stale');
      writeFileSync(join(orphanAfter, 'ctx-stale.md'), 'stale');
      utimesSync(contextDir, twoDaysAgo, twoDaysAgo);
      utimesSync(orphanBefore, twoDaysAgo, twoDaysAgo);
      utimesSync(orphanAfter, twoDaysAgo, twoDaysAgo);

      const managerB = makeManager(tmp(), brainBDir, {
        globalDir,
      });
      await managerB.init();
      await waitUntil(
        () => !existsSync(orphanBefore) && !existsSync(orphanAfter),
        () => ({
          orphanBefore: existsSync(orphanBefore),
          orphanAfter: existsSync(orphanAfter),
          keepExists: existsSync(sentinelFile),
        }),
      );
      expect(existsSync(sentinelFile)).toBe(true);

      writeFileSync(settingsApplied, '');
      await waitUntil(
        () => managerA.getInfo(info.threadId)?.title === 'Check $123 budget',
        () => managerA.getInfo(info.threadId),
      );
      expect(managerA.getInfo(info.threadId)?.title).toBe('Check $123 budget');
      await managerA.closeThread(info.threadId);
    }, 60_000);

    test('restores a valid persisted chatContextDir across reload, preserves it when reopening without additionalDirectories, and rejects invalid chatContextDir values', async () => {
      const globalDir = tmp();
      const brainDir = tmp();
      const contentDir = tmp();
      const tempParent = join(tmp(), 'ok-chat-ctx-restored');
      const unrelatedDir = tmp();
      const unrelatedFile = join(unrelatedDir, 'keep.txt');
      writeFileSync(unrelatedFile, 'do-not-delete');
      writeResumableAgentEntry(brainDir, 'resumable-no-add-dirs', {
        FAKE_CAPS: 'resume,load',
      });

      const manager1 = makeManager(contentDir, brainDir, { globalDir });
      await manager1.init();
      const created = await manager1.createThread({
        agent: { source: 'custom', id: 'resumable-no-add-dirs' },
        prompt: 'hello',
      });
      await waitUntil(
        () => manager1.getInfo(created.threadId)?.status === 'ready',
        () => manager1.getInfo(created.threadId),
      );
      await manager1.closeThread(created.threadId);
      await manager1.destroy();

      const restoredContextDir = join(tempParent, created.threadId);
      mkdirSync(restoredContextDir, { recursive: true });
      const restoredFile = join(restoredContextDir, 'ctx-restored.md');
      writeFileSync(restoredFile, 'saved context');

      const metaPath = join(globalDir, 'threads', `${created.threadId}.meta.json`);
      const validMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
      writeFileSync(metaPath, JSON.stringify({ ...validMeta, chatContextDir: restoredContextDir }));

      const manager2 = makeManager(contentDir, brainDir, { globalDir });
      await manager2.init();
      await manager2.resumeThread(created.threadId, 'follow up');
      await waitUntil(
        () => manager2.getInfo(created.threadId)?.status === 'ready',
        () => manager2.getInfo(created.threadId),
      );
      await manager2.closeThread(created.threadId);
      await manager2.deleteThread(created.threadId);
      await manager2.destroy();
      expect(existsSync(restoredFile)).toBe(false);

      const manager3 = makeManager(contentDir, brainDir, { globalDir });
      await manager3.init();
      const second = await manager3.createThread({
        agent: { source: 'custom', id: 'resumable-no-add-dirs' },
        prompt: 'second',
      });
      await waitUntil(
        () => manager3.getInfo(second.threadId)?.status === 'ready',
        () => manager3.getInfo(second.threadId),
      );
      await manager3.closeThread(second.threadId);
      await manager3.destroy();
      const secondMetaPath = join(globalDir, 'threads', `${second.threadId}.meta.json`);
      const secondMeta = JSON.parse(readFileSync(secondMetaPath, 'utf8')) as Record<
        string,
        unknown
      >;
      writeFileSync(
        secondMetaPath,
        JSON.stringify({ ...secondMeta, chatContextDir: unrelatedDir }),
      );

      const manager4 = makeManager(contentDir, brainDir, { globalDir });
      await manager4.init();
      await manager4.deleteThread(second.threadId);
      await manager4.destroy();
      expect(readFileSync(unrelatedFile, 'utf8')).toBe('do-not-delete');
    }, 60_000);

    test('an agent that uses session modes starts in the saved mode', async () => {
      const localDir = tmp();
      const logPath = writeSettingsAgent(localDir, 'session-modes');
      const manager = makeManager(tmp(), localDir);

      const run = await firstPrompt(manager, logPath, { configOptions: {}, mode: 'autoEdit' });

      expect(run.prompt).toEqual({ promptModel: 'sonnet', promptMode: 'autoEdit' });
      expect(manager.getInfo(run.threadId)?.newChatSettingsStale).toBeUndefined();
      await manager.closeThread(run.threadId);
    }, 30_000);

    test('saved values the agent no longer offers are reported with what the chat uses instead until a pick takes effect', async () => {
      const localDir = tmp();
      const logPath = writeSettingsAgent(localDir, 'session-modes');
      const manager = makeManager(tmp(), localDir);

      const run = await firstPrompt(manager, logPath, {
        configOptions: { model: 'haiku', effort: 'high' },
        mode: 'yoloOld',
      });

      expect(run.prompt).toEqual({ promptModel: 'sonnet', promptMode: 'default' });
      expect(manager.getInfo(run.threadId)?.newChatSettingsStale).toEqual([
        {
          kind: 'config-option',
          optionId: 'model',
          optionName: 'Model',
          saved: 'haiku',
          nowUsing: 'Sonnet 5.6',
        },
        { kind: 'config-option', optionId: 'effort', saved: 'high' },
        { kind: 'mode', saved: 'yoloOld', nowUsing: 'Default' },
      ]);

      const skipped = manager.getInfo(run.threadId)?.newChatSettingsStale;
      await expect(manager.setConfigOption(run.threadId, 'model', 'haiku')).rejects.toMatchObject({
        code: 'not-ready',
        message: 'unknown value',
      });
      expect(await manager.setConfigOption(run.threadId, 'model', 'kept-out')).toBe(false);
      await expect(manager.setMode(run.threadId, 'yoloOld')).rejects.toMatchObject({
        code: 'not-ready',
        message: 'unknown mode',
      });
      expect(manager.getInfo(run.threadId)?.newChatSettingsStale).toEqual(skipped);

      expect(await manager.setConfigOption(run.threadId, 'model', 'opus')).toBe(true);
      expect(await manager.setMode(run.threadId, 'autoEdit')).toBe(true);
      expect(manager.getInfo(run.threadId)?.newChatSettingsStale).toEqual([
        { kind: 'config-option', optionId: 'effort', saved: 'high' },
      ]);
      await manager.closeThread(run.threadId);
    }, 30_000);

    test.skipIf(process.platform === 'win32').each([
      { saved: 'claude-opus-5-6', asked: ['opus'], runsOn: 'opus', reported: undefined },
      {
        saved: 'claude-opus-4-1',
        asked: [],
        runsOn: 'sonnet',
        reported: [
          {
            kind: 'config-option',
            optionId: 'model',
            optionName: 'Model',
            saved: 'claude-opus-4-1',
            nowUsing: 'Sonnet 5.6',
          },
        ],
      },
    ])(
      'with $saved saved, a chat with Claude that lists Opus 5.6 as opus starts on $runsOn',
      async ({ saved, asked, runsOn, reported }) => {
        const localDir = tmp();
        const binDir = tmp();
        const logPath = writeSettingsAgent(localDir, 'config-options');
        writeRegistryAgentCommands(binDir, join(localDir, 'settings-agent.mjs'));
        const manager = registryManagerFor('claude-acp', tmp(), localDir, binDir);
        await manager.init();

        const run = await firstPrompt(
          manager,
          logPath,
          { configOptions: { model: saved } },
          { source: 'registry', id: 'claude-acp' },
        );

        expect(agentLog(logPath).flatMap(({ modelAsked }) => modelAsked ?? [])).toEqual(asked);
        expect(run.prompt).toMatchObject({ promptModel: runsOn });
        expect(manager.getInfo(run.threadId)?.newChatSettingsStale).toEqual(reported);
        await manager.closeThread(run.threadId);
      },
      30_000,
    );

    test('a skipped mode is reported until a pick of the mode option takes effect', async () => {
      const localDir = tmp();
      const logPath = writeSettingsAgent(localDir, 'config-options');
      const manager = makeManager(tmp(), localDir);

      const run = await firstPrompt(manager, logPath, { configOptions: {}, mode: 'yoloOld' });
      const skipped = [{ kind: 'mode', saved: 'yoloOld', nowUsing: 'Default' }];
      expect(manager.getInfo(run.threadId)?.newChatSettingsStale).toEqual(skipped);

      expect(await manager.setConfigOption(run.threadId, 'model', 'opus')).toBe(true);
      expect(manager.getInfo(run.threadId)?.newChatSettingsStale).toEqual(skipped);
      expect(await manager.setConfigOption(run.threadId, 'mode', 'plan')).toBe(true);
      expect(manager.getInfo(run.threadId)?.newChatSettingsStale).toBeUndefined();
      await manager.closeThread(run.threadId);
    }, 30_000);

    test('an agent whose capabilities offer a larger window is launched with its largest', async () => {
      const localDir = tmp();
      const logPath = writeSettingsAgent(localDir, 'config-options');
      const manager = makeManager(tmp(), localDir, { agentCapabilities: largerWindowAgent });

      const run = await firstPrompt(manager, logPath, {
        configOptions: {},
        contextWindow: 'largest',
      });

      expect(JSON.parse(String(run.launch))).toEqual({ model_context_window: 872_000 });
      expect(manager.getInfo(run.threadId)?.contextWindow).toBe(872_000);
      expect(manager.getInfo(run.threadId)?.newChatSettingsStale).toBeUndefined();
      await manager.closeThread(run.threadId);
    }, 30_000);

    test('an agent with no larger window reports the saved window as not applied', async () => {
      const localDir = tmp();
      const logPath = writeSettingsAgent(localDir, 'config-options');
      const manager = makeManager(tmp(), localDir);

      const run = await firstPrompt(manager, logPath, {
        configOptions: {},
        contextWindow: 'largest',
      });

      expect(run.launch).toBeNull();
      expect(manager.getInfo(run.threadId)?.contextWindow).toBeUndefined();
      expect(manager.getInfo(run.threadId)?.newChatSettingsStale).toEqual([
        { kind: 'context-window' },
      ]);
      await manager.closeThread(run.threadId);
    }, 30_000);

    test('a chat started without saved settings keeps the agent defaults', async () => {
      const localDir = tmp();
      const logPath = writeSettingsAgent(localDir, 'config-options');
      const manager = makeManager(tmp(), localDir, { agentCapabilities: largerWindowAgent });

      const run = await firstPrompt(manager, logPath);

      expect(agentLog(logPath)).toEqual([
        { launch: null },
        { promptModel: 'sonnet', promptMode: 'default' },
      ]);
      await manager.closeThread(run.threadId);
    }, 30_000);
  });

  test('prompt capabilities: advertised at initialize, land on thread info', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const agentPath = join(localDir, 'prompt-caps-agent.mjs');
    writeFileSync(
      agentPath,
      `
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
    const reply = (result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') {
      reply({
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true } },
      });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 's1' });
    } else if (msg.method === 'session/prompt') {
      reply({ stopReason: 'end_turn' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
    );
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        { id: 'caps-agent', name: 'Caps Agent', command: 'node', args: [agentPath] },
      ]),
    );
    const manager = makeManager(contentDir, localDir);

    const info = await manager.createThread({ agent: { source: 'custom', id: 'caps-agent' } });
    expect(info.promptCapabilities).toBeNull();
    const deadline = Date.now() + 15_000;
    while (manager.getInfo(info.threadId)?.status !== 'ready') {
      if (Date.now() > deadline) {
        throw new Error(`timed out; info: ${JSON.stringify(manager.getInfo(info.threadId))}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(manager.getInfo(info.threadId)?.promptCapabilities).toEqual({
      image: true,
      embeddedContext: true,
    });

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('initialize handshake: sends clientInfo implementation metadata', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const agentPath = join(localDir, 'client-info-agent.mjs');
    const capturePath = join(localDir, 'initialize-params.json');
    writeFileSync(
      agentPath,
      `
import { writeFileSync } from 'node:fs';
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
    const reply = (result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') {
      writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(msg.params));
      reply({ protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 's1' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
    );
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        { id: 'client-info-agent', name: 'Client Info Agent', command: 'node', args: [agentPath] },
      ]),
    );
    const manager = makeManager(contentDir, localDir);

    const info = await manager.createThread({
      agent: { source: 'custom', id: 'client-info-agent' },
    });
    const deadline = Date.now() + 15_000;
    while (manager.getInfo(info.threadId)?.status !== 'ready') {
      if (Date.now() > deadline) {
        throw new Error(`timed out; info: ${JSON.stringify(manager.getInfo(info.threadId))}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    const params = JSON.parse(readFileSync(capturePath, 'utf8')) as {
      clientInfo?: unknown;
      clientCapabilities?: unknown;
    };
    expect(params.clientInfo).toEqual({
      name: 'openknowledge',
      title: 'OpenKnowledge',
      version: RUNTIME_VERSION,
    });
    expect(params.clientCapabilities).toBeDefined();

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('a host without file access offers the agent no fs capabilities and needs no session manager', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const agentPath = join(localDir, 'client-info-agent.mjs');
    const capturePath = join(localDir, 'initialize-params.json');
    writeFileSync(
      agentPath,
      `
import { writeFileSync } from 'node:fs';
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
    const reply = (result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') {
      writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(msg.params));
      reply({ protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 's1' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
    );
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        { id: 'client-info-agent', name: 'Client Info Agent', command: 'node', args: [agentPath] },
      ]),
    );
    const manager = makeManager(contentDir, localDir, {
      hostFileAccess: false,
      sessionManager: undefined,
    });

    const info = await manager.createThread({
      agent: { source: 'custom', id: 'client-info-agent' },
    });
    const deadline = Date.now() + 15_000;
    while (manager.getInfo(info.threadId)?.status !== 'ready') {
      if (Date.now() > deadline) {
        throw new Error(`timed out; info: ${JSON.stringify(manager.getInfo(info.threadId))}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    const params = JSON.parse(readFileSync(capturePath, 'utf8')) as {
      clientInfo?: unknown;
      clientCapabilities?: unknown;
    };
    expect(params.clientCapabilities).toMatchObject({
      fs: { readTextFile: false, writeTextFile: false },
    });

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('a host without file access refuses filesystem requests from an agent that ignores capabilities', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const agentPath = join(localDir, 'fs-refusal-agent.mjs');
    const capturePath = join(localDir, 'fs-responses.json');
    const sourcePath = join(contentDir, 'source.txt');
    const writePath = join(contentDir, 'written.txt');
    writeFileSync(sourcePath, 'private source');
    writeFileSync(
      agentPath,
      `
import { renameSync, writeFileSync } from 'node:fs';
const capturePath = ${JSON.stringify(capturePath)};
const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const responses = [];
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf('\\n');
  while (index !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    index = buffer.indexOf('\\n');
    if (line.trim() === '') continue;
    const message = JSON.parse(line);
    const reply = (result) => write({ jsonrpc: '2.0', id: message.id, result });
    if (message.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: {} });
    } else if (message.method === 'session/new') {
      reply({ sessionId: 's1' });
      write({ jsonrpc: '2.0', id: 91, method: 'fs/read_text_file', params: { sessionId: 's1', path: ${JSON.stringify(sourcePath)} } });
      write({ jsonrpc: '2.0', id: 92, method: 'fs/write_text_file', params: { sessionId: 's1', path: ${JSON.stringify(writePath)}, content: 'should not land' } });
    } else if (message.id === 91 || message.id === 92) {
      responses.push(message);
      if (responses.length === 2) {
        const pending = capturePath + '.pending';
        writeFileSync(pending, JSON.stringify(responses));
        renameSync(pending, capturePath);
      }
    } else if (message.id !== undefined) {
      reply({});
    }
  }
});
`,
    );
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        { id: 'fs-refusal-agent', name: 'FS Refusal Agent', command: 'node', args: [agentPath] },
      ]),
    );
    const manager = makeManager(contentDir, localDir, {
      hostFileAccess: false,
      sessionManager: undefined,
    });

    const info = await manager.createThread({
      agent: { source: 'custom', id: 'fs-refusal-agent' },
    });
    await waitUntil(() => existsSync(capturePath), 15_000, 'filesystem refusal responses');
    const responses = JSON.parse(readFileSync(capturePath, 'utf8')) as unknown;
    expect(responses).toEqual([
      {
        jsonrpc: '2.0',
        id: 91,
        error: {
          code: -32601,
          message: '"Method not found": fs/read_text_file',
          data: { method: 'fs/read_text_file' },
        },
      },
      {
        jsonrpc: '2.0',
        id: 92,
        error: {
          code: -32601,
          message: '"Method not found": fs/write_text_file',
          data: { method: 'fs/write_text_file' },
        },
      },
    ]);
    expect(readFileSync(sourcePath, 'utf8')).toBe('private source');
    expect(existsSync(writePath)).toBe(false);

    manager.sendPrompt(info.threadId, 'still usable');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      15_000,
      'usable thread after filesystem refusals',
    );

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('available commands: captured from available_commands_update; env note rides only the first wire prompt', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const agentPath = join(localDir, 'commands-agent.mjs');
    writeFileSync(
      agentPath,
      `
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const notify = (update) =>
  write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update } });
let prompts = 0;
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
    const reply = (result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 's1' });
      notify({
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'review', description: 'Review the current diff' },
        ],
      });
    } else if (msg.method === 'session/prompt') {
      prompts += 1;
      notify({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'received:' + msg.params.prompt[0].text },
      });
      if (prompts === 1) {
        notify({
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'review', description: 'Review the current diff' },
            { name: 'plan', description: 'Draft a plan' },
          ],
        });
      }
      reply({ stopReason: 'end_turn' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
    );
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        { id: 'commands-agent', name: 'Commands Agent', command: 'node', args: [agentPath] },
      ]),
    );
    const manager = makeManager(contentDir, localDir);

    const info = await manager.createThread({ agent: { source: 'custom', id: 'commands-agent' } });
    expect(info.availableCommands).toBeNull();

    const events: Array<{ seq: number; event: ThreadEvent }> = [];
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') events.push({ seq: frame.seq, event: frame.event });
      if (frame.op === 'events') {
        for (const [i, event] of frame.events.entries()) {
          events.push({ seq: frame.fromSeq + i, event });
        }
      }
    });
    const waitFor = async (pred: () => boolean, ms: number): Promise<void> => {
      const deadline = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > deadline) {
          throw new Error(`timed out; info: ${JSON.stringify(manager.getInfo(info.threadId))}`);
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    };

    await waitFor(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000);
    await waitFor(
      () => (manager.getInfo(info.threadId)?.availableCommands ?? []).length > 0,
      10_000,
    );
    expect(manager.getInfo(info.threadId)?.availableCommands).toEqual([
      { name: 'review', description: 'Review the current diff' },
    ]);

    const receivedTexts = () =>
      events
        .map((e) => e.event)
        .filter((e) => e.kind === 'session_update')
        .map((e) => (e.update as { content?: { text?: string } }).content?.text ?? '')
        .filter((text) => text.startsWith('received:'));

    manager.sendPrompt(info.threadId, '/review the diff');
    await waitFor(() => receivedTexts().length === 1, 15_000);
    expect(receivedTexts()[0]).toBe('received:/review the diff');

    await waitFor(
      () => (manager.getInfo(info.threadId)?.availableCommands ?? []).length === 2,
      10_000,
    );

    await waitFor(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000);
    manager.sendPrompt(info.threadId, '/plan the rollout');
    await waitFor(() => receivedTexts().length === 2, 15_000);
    expect(receivedTexts()[1]).toBe('received:/plan the rollout');

    await waitFor(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000);
    manager.sendPrompt(info.threadId, 'first hello');
    await waitFor(() => receivedTexts().length === 3, 15_000);
    expect(receivedTexts()[2]).toBe(`received:${stagedSkillNote(localDir)}\n\nfirst hello`);
    const userMessages = events
      .map((e) => e.event)
      .filter((e) => e.kind === 'user_message')
      .map((e) => e.content);
    expect(userMessages).toEqual(['/review the diff', '/plan the rollout', 'first hello']);

    await waitFor(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000);
    manager.sendPrompt(info.threadId, 'second hello');
    await waitFor(() => receivedTexts().length === 4, 15_000);
    expect(receivedTexts()[3]).toBe('received:second hello');
    expect(manager.getInfo(info.threadId)?.createdAt).toBe(info.createdAt);

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('every update an agent sends before answering a prompt is stored inside that turn, and a queued prompt starts after them', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const agentPath = join(localDir, 'ordered-agent.mjs');
    writeFileSync(
      agentPath,
      `
const send = (...messages) =>
  process.stdout.write(messages.map((message) => JSON.stringify(message) + '\\n').join(''));
const update = (body) => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { sessionId: 's1', update: body },
});
const say = (text) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const answer = (id, result) => ({ jsonrpc: '2.0', id, result });
let heldPromptId = null;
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
    if (msg.method === 'initialize') {
      send(answer(msg.id, { protocolVersion: 1, agentCapabilities: {} }));
    } else if (msg.method === 'session/new') {
      send(answer(msg.id, { sessionId: 's1' }));
    } else if (msg.method === 'session/prompt' && heldPromptId === null) {
      heldPromptId = msg.id;
      send(update({ sessionUpdate: 'tool_call', toolCallId: 'edit', title: 'Edit', status: 'in_progress' }));
      send({
        jsonrpc: '2.0',
        id: 'permission',
        method: 'session/request_permission',
        params: {
          sessionId: 's1',
          toolCall: { toolCallId: 'edit' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      });
    } else if (msg.method === 'session/prompt') {
      send(say('Second turn done.'), answer(msg.id, { stopReason: 'end_turn' }));
    } else if (msg.id === 'permission') {
      send(
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed' }),
        say('First turn done.'),
        answer(heldPromptId, { stopReason: 'end_turn' }),
      );
    } else if (msg.id !== undefined && msg.method !== undefined) {
      send(answer(msg.id, {}));
    }
  }
});
`,
    );
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        { id: 'ordered-agent', name: 'Ordered Agent', command: 'node', args: [agentPath] },
      ]),
    );
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'ordered-agent' } });

    const events: Array<{ seq: number; event: ThreadEvent }> = [];
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') events.push({ seq: frame.seq, event: frame.event });
      if (frame.op === 'events') {
        for (const [i, event] of frame.events.entries()) {
          events.push({ seq: frame.fromSeq + i, event });
        }
      }
    });
    const waitFor = async (pred: () => boolean, what: string): Promise<void> => {
      try {
        await waitUntil(pred, 15_000, what);
      } catch (err) {
        throw new Error(
          `${err instanceof Error ? err.message : String(err)}; events: ${JSON.stringify(events.map((e) => e.event.kind))}`,
        );
      }
    };

    await waitFor(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      'the agent to go ready',
    );
    manager.sendPrompt(info.threadId, 'Edit the file');
    await waitFor(
      () => events.some((e) => e.event.kind === 'permission_request'),
      'the first turn to ask for permission',
    );
    manager.sendPrompt(info.threadId, 'Then summarize');
    expect(manager.getInfo(info.threadId)?.queue).toHaveLength(1);
    const request = events.find((e) => e.event.kind === 'permission_request')?.event;
    if (request?.kind !== 'permission_request') throw new Error('unreachable');
    manager.respondPermission(info.threadId, request.requestId, {
      kind: 'selected',
      optionId: 'allow',
    });
    await waitFor(
      () =>
        events.filter((e) => e.event.kind === 'turn_ended').length === 2 &&
        manager.getInfo(info.threadId)?.status === 'ready',
      'both turns to end',
    );

    const seqs = events.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    const transcript = events.flatMap(({ event }) => {
      if (event.kind === 'user_message') return [`user: ${event.content}`];
      if (event.kind === 'turn_started' || event.kind === 'turn_ended') return [event.kind];
      if (event.kind !== 'session_update') return [];
      const update = event.update as { sessionUpdate: string; content?: { text?: string } };
      const text = update.content?.text;
      return [text === undefined ? update.sessionUpdate : `${update.sessionUpdate}: ${text}`];
    });
    expect(transcript).toEqual([
      'user: Edit the file',
      'turn_started',
      'tool_call',
      'tool_call_update',
      'agent_message_chunk: First turn done.',
      'turn_ended',
      'user: Then summarize',
      'turn_started',
      'agent_message_chunk: Second turn done.',
      'turn_ended',
    ]);

    await manager.closeThread(info.threadId);
  }, 30_000);
});

function launchesIn(launchLog: string): string[] {
  return existsSync(launchLog)
    ? readFileSync(launchLog, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
    : [];
}

function writeResumableCascadingConfigAgent(localDir: string): void {
  const agentPath = join(localDir, 'cascade-agent.mjs');
  writeFileSync(
    agentPath,
    `
let model = 'sonnet';
let thinkingEnabled = false;
let thought = 'med';
const thoughtOptions = () =>
  model === 'opus' && thinkingEnabled
    ? [{ value: 'low', name: 'Low' }, { value: 'med', name: 'Med' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'XHigh' }]
    : [{ value: 'low', name: 'Low' }, { value: 'med', name: 'Med' }];
const configOptions = () => [
  { id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: thought,
    options: thoughtOptions() },
  { id: 'thinking_enabled', name: 'Thinking enabled', category: 'other', type: 'boolean', currentValue: thinkingEnabled },
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
    options: [{ value: 'sonnet', name: 'Sonnet' }, { value: 'opus', name: 'Opus' }] },
];
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf('\\n');
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\\n');
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    const reply = (result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 'cascade-session', configOptions: configOptions() });
    } else if (msg.method === 'session/resume') {
      reply({ configOptions: configOptions() });
    } else if (msg.method === 'session/set_config_option') {
      const { configId, value } = msg.params;
      if (configId === 'model') {
        model = value;
        thought = 'med';
      } else if (configId === 'thinking_enabled') {
        thinkingEnabled = value;
      } else if (configId === 'thought_level' && thoughtOptions().some((o) => o.value === value)) {
        thought = value;
      }
      reply({ configOptions: configOptions() });
    } else if (msg.method === 'session/prompt') {
      reply({ stopReason: 'end_turn' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([
      { id: 'cascade-agent', name: 'Cascade Agent', command: 'node', args: [agentPath] },
    ]),
  );
}

function writeStreamerAgentEntry(localDir: string, id: string): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const notify = (update) =>
  write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-fixed', update } });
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
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 'sess-fixed' });
    } else if (msg.method === 'session/prompt') {
      for (const w of 'ABCDEFGH') notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: w } });
      for (const w of 'think') notify({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: w } });
      for (const w of 'IJKLMNOP') notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: w } });
      reply({ stopReason: 'end_turn' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath] }]),
  );
}

function writeReleaseGatedAgentEntry(localDir: string, id: string, releasePath: string): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
const RELEASE = ${JSON.stringify(releasePath)};
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const released = () =>
  new Promise((resolve) => {
    const check = () => (existsSync(RELEASE) ? resolve() : setTimeout(check, 10));
    check();
  });
for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') {
    reply({ protocolVersion: 1, agentCapabilities: {} });
  } else if (msg.method === 'session/new') {
    await released();
    reply({ sessionId: 'released-session' });
  } else if (msg.method === 'session/prompt') {
    reply({ stopReason: 'end_turn' });
  } else if (msg.id !== undefined) {
    reply({});
  }
}
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath] }]),
  );
}

type OrderedFrame =
  | { readonly op: 'info'; readonly info: ThreadInfo }
  | { readonly op: 'events'; readonly seqs: readonly number[]; readonly events: ThreadEvent[] };

interface Announcement {
  readonly announces: (info: ThreadInfo) => boolean;
  readonly announced: (event: ThreadEvent) => boolean;
}

function framesPromptingOn(
  manager: AcpThreadManager,
  threadId: string,
  announcement: Announcement,
): { readonly frames: OrderedFrame[]; readonly sink: (frame: ThreadServerFrame) => void } {
  const frames: OrderedFrame[] = [];
  const sink = (frame: ThreadServerFrame): void => {
    if (frame.op === 'events') {
      frames.push({
        op: 'events',
        seqs: frame.events.map((_, index) => frame.fromSeq + index),
        events: frame.events,
      });
    } else if (frame.op === 'event') {
      frames.push({ op: 'events', seqs: [frame.seq], events: [frame.event] });
    } else if (frame.op === 'info') {
      const first =
        announcement.announces(frame.info) &&
        !frames.some((seen) => seen.op === 'info' && announcement.announces(seen.info));
      frames.push({ op: 'info', info: frame.info });
      if (first) queueMicrotask(() => manager.sendPrompt(threadId, 'first question'));
    }
  };
  return { frames, sink };
}

function promptBroadcast(frames: readonly OrderedFrame[]): boolean {
  return frames.some(
    (frame) => frame.op === 'events' && frame.events.some((event) => event.kind === 'user_message'),
  );
}

function expectAnnouncedBeforeBroadcast(
  frames: readonly OrderedFrame[],
  announcement: Announcement,
): void {
  const infoIndex = frames.findIndex(
    (frame) => frame.op === 'info' && announcement.announces(frame.info),
  );
  const info = frames[infoIndex];
  if (info?.op !== 'info') throw new Error('no info frame made the announcement');
  const announcedSeq = info.info.lastSeq;
  const seqsOf = (from: number, to: number): number[] =>
    frames.slice(from, to).flatMap((frame) => (frame.op === 'events' ? frame.seqs : []));
  const delivered = frames.flatMap((frame) =>
    frame.op === 'events'
      ? frame.events.map((event, index) => ({ seq: frame.seqs[index], event }))
      : [],
  );

  expect
    .soft(
      delivered.find(({ event }) => announcement.announced(event))?.seq,
      'the info frame counts the event it announces',
    )
    .toBe(announcedSeq);
  expect
    .soft(seqsOf(0, infoIndex), 'the announced event is not broadcast before the info frame')
    .not.toContain(announcedSeq);
  expect
    .soft(
      seqsOf(infoIndex + 1, frames.length),
      'the announced event is broadcast after the info frame',
    )
    .toContain(announcedSeq);
  expect
    .soft(
      delivered.find(({ event }) => event.kind === 'user_message')?.seq,
      'a prompt sent on the info frame lands above its count',
    )
    .toBeGreaterThan(announcedSeq);
}

describe('thread status transitions', () => {
  test('the info frame announcing ready counts its status event before that event is broadcast, and a prompt sent on it lands above that count', async () => {
    const localDir = tmp();
    const release = join(tmp(), 'release');
    writeReleaseGatedAgentEntry(localDir, 'gated-start', release);
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gated-start' } });
    const ready: Announcement = {
      announces: (shown) => shown.status === 'ready',
      announced: (event) => event.kind === 'status' && event.status === 'ready',
    };
    const recorder = framesPromptingOn(manager, info.threadId, ready);
    const subscribed = await manager.subscribe(info.threadId, 0, recorder.sink);
    expect(subscribed.status).toBe('spawning');

    writeFileSync(release, '');
    await waitUntil(
      () => promptBroadcast(recorder.frames),
      15_000,
      'the prompt sent on the ready info frame to be broadcast',
    );

    expectAnnouncedBeforeBroadcast(recorder.frames, ready);
  }, 40_000);

  test('each status change of a turn is reported with what moved it, from where and to where', async () => {
    const localDir = tmp();
    writeStreamerAgentEntry(localDir, 'streamer');
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const manager = makeManager(tmp(), localDir, { log: capturingLog(lines) });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'streamer' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'hello');
    await waitUntil(
      () =>
        lines.some(
          (line) =>
            line.obj.event === 'acp.thread_status.transition' && line.obj.trigger === 'turn-ended',
        ),
      15_000,
      'the turn to end',
    );

    const transitions = lines
      .filter((line) => line.obj.event === 'acp.thread_status.transition')
      .map((line) => line.obj);
    expect(transitions.map(({ from, to, trigger }) => `${from} -> ${to} on ${trigger}`)).toEqual([
      'spawning -> ready on session-opened',
      'ready -> running on turn-started',
      'running -> ready on turn-ended',
    ]);
    for (const transition of transitions) {
      expect(transition).toMatchObject({
        threadId: info.threadId,
        agentId: 'streamer',
        durationMs: expect.any(Number),
      });
    }
    expect(manager.getInfo(info.threadId)?.status).toBe('ready');
  }, 40_000);

  test('each turn state change is reported with what moved it, from where and to where', async () => {
    const localDir = tmp();
    writeStreamerAgentEntry(localDir, 'streamer');
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const manager = makeManager(tmp(), localDir, { log: capturingLog(lines) });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'streamer' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'hello');
    await waitUntil(
      () =>
        lines.some(
          (line) => line.obj.event === 'acp.turn.transition' && line.obj.trigger === 'settled',
        ),
      15_000,
      'the turn to end',
    );

    const transitions = lines
      .filter((line) => line.obj.event === 'acp.turn.transition')
      .map((line) => line.obj);
    expect(transitions.map(({ from, to, trigger }) => `${from} -> ${to} on ${trigger}`)).toEqual([
      'idle -> running on started',
      'running -> idle on settled',
    ]);
    for (const transition of transitions) {
      expect(transition).toMatchObject({
        threadId: info.threadId,
        agentId: 'streamer',
        durationMs: expect.any(Number),
      });
    }
  }, 40_000);
});

describe('AcpThreadManager persistence + resume', () => {
  type Collected = Array<{ seq: number; event: ThreadEvent }>;
  const collector = (into: Collected) => (frame: ThreadServerFrame) => {
    if (frame.op === 'event') into.push({ seq: frame.seq, event: frame.event });
    if (frame.op === 'events') {
      for (const [i, event] of frame.events.entries()) {
        into.push({ seq: frame.fromSeq + i, event });
      }
    }
  };
  const kinds = (events: Collected): string[] => events.map((e) => e.event.kind);
  const notedEcho = (localDir: string, text: string): string =>
    `echo:${stagedSkillNote(localDir)}\n\n${text}`;
  const agentChunks = (events: Collected): string[] =>
    events
      .map((e) => e.event)
      .filter((e) => e.kind === 'session_update')
      .map(
        (e) => (e as { update?: { sessionUpdate?: string; content?: { text?: string } } }).update,
      )
      .filter((update) => update?.sessionUpdate === 'agent_message_chunk')
      .map((update) => update?.content?.text ?? '');

  const chunkText = (e: ThreadEvent): string =>
    e.kind === 'session_update'
      ? ((e.update as unknown as { content?: { text?: string } }).content?.text ?? '')
      : '';
  const chunksOfKind = (events: Collected, kind: string): ThreadEvent[] =>
    events
      .map((e) => e.event)
      .filter(
        (e) =>
          e.kind === 'session_update' &&
          (e.update as unknown as { sessionUpdate?: string }).sessionUpdate === kind,
      );

  test('a streamed chunk burst folds into far fewer transcript events, boundaries intact', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeStreamerAgentEntry(localDir, 'streamer');
    const manager = makeManager(contentDir, localDir, { projectSkillSourceDir: null });
    await manager.init();
    const threadId = await runOneTurn(manager, 'streamer', 'go');

    const live: Collected = [];
    await manager.subscribe(threadId, 0, collector(live));

    expect(live.map((e) => e.seq)).toEqual(live.map((_, i) => i));

    const messageChunks = chunksOfKind(live, 'agent_message_chunk');
    const thoughtChunks = chunksOfKind(live, 'agent_thought_chunk');
    expect(messageChunks.map(chunkText).join('')).toBe('ABCDEFGHIJKLMNOP');
    expect(thoughtChunks.map(chunkText).join('')).toBe('think');
    expect(messageChunks.length).toBeGreaterThanOrEqual(2);
    expect(messageChunks.length).toBeLessThan(16);
    expect(thoughtChunks.length).toBeLessThan(5);

    await manager.closeThread(threadId);
    const manager2 = makeManager(contentDir, localDir, { projectSkillSourceDir: null });
    await manager2.init();
    const replayed: Collected = [];
    await manager2.subscribe(threadId, 0, collector(replayed));
    expect(replayed.map((e) => e.seq)).toEqual(replayed.map((_, i) => i));
    expect(chunksOfKind(replayed, 'agent_message_chunk').map(chunkText).join('')).toBe(
      'ABCDEFGHIJKLMNOP',
    );
  }, 45_000);

  test('a thread with an agent that is no longer defined replays from history and refuses to resume', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'retired', { FAKE_CAPS: 'resume,load' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'retired', 'remember me');
    await manager.closeThread(threadId);
    await manager.destroy();

    const next = makeManager(contentDir, localDir, { testAgentsFile: undefined });
    await next.init();
    expect(next.getInfo(threadId)?.archived).toBe(true);
    const replayed: Collected = [];
    await next.subscribe(threadId, 0, collector(replayed));
    expect(agentChunks(replayed).join('')).toContain('remember me');
    await expect(next.resumeThread(threadId)).rejects.toMatchObject({
      code: 'unknown-agent',
      message: 'This agent is no longer available.',
    });
    expect(next.getInfo(threadId)?.archived).toBe(true);
  }, 45_000);

  test('a verified Cloud workbench move resumes the same session in the new cwd without bulk transcript rewrites', async () => {
    const home = realpathSync(tmp());
    const oldCwd = join(home, '.ok/agents/projects/demo/workbench');
    const newCwd = join(home, '.openknowledge/agents/projects/demo/workbench');
    const globalDir = join(home, '.ok');
    const localDir = tmp();
    mkdirSync(oldCwd, { recursive: true });
    mkdirSync(dirname(newCwd), { recursive: true });
    const cwdLog = join(home, 'agent-cwd.jsonl');
    writeResumableAgentEntry(localDir, 'migrated-resume', {
      FAKE_CAPS: 'resume,load',
      FAKE_CWD_LOG: cwdLog,
    });
    const manager = makeManager(oldCwd, localDir, { globalDir });
    await manager.init();
    const threadId = await runOneTurn(manager, 'migrated-resume', 'keep this session');
    await manager.closeThread(threadId);
    await manager.destroy();
    const metaPath = join(globalDir, 'threads', `${threadId}.meta.json`);
    const originalMeta = readFileSync(metaPath, 'utf8');
    renameSync(oldCwd, newCwd);
    writeFileSync(cwdLog, '');
    const next = makeManager(newCwd, localDir, { globalDir, legacyCwds: [oldCwd] });
    await next.init();
    expect(next.listThreads().some((thread) => thread.threadId === threadId)).toBe(true);
    expect(readFileSync(metaPath, 'utf8')).toBe(originalMeta);
    await next.resumeThread(threadId);
    await waitUntil(
      () => next.getInfo(threadId)?.status === 'ready',
      15_000,
      'resumed migrated agent',
    );
    const calls: unknown[] = readFileSync(cwdLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(calls).toContainEqual({
      method: 'session/resume',
      cwd: newCwd,
      requestedCwd: newCwd,
      sessionId: 'sess-fixed',
    });
    expect(internals(next).sessionId(threadId)).toBe('sess-fixed');
    expect(existsSync(oldCwd)).toBe(false);
  }, 45_000);

  test('archived chats display Claude while keeping their chat title', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const store = new ThreadPersistenceStore({ primaryDir: localDir, log });
    await store.init();
    const threadId = crypto.randomUUID();
    const agentRef = { id: 'claude-acp', source: 'registry' } as const;
    const info: ThreadInfo = {
      threadId,
      agent: { ...agentRef, name: 'Claude Agent' },
      title: 'Claude Agent research',
      status: 'exited',
      createdAt: 1,
      lastActivityAt: 1,
      modes: null,
      configOptions: null,
      lastSeq: -1,
      archived: true,
    };
    expect(
      await store.writeMeta(threadId, {
        version: 1,
        info,
        agentRef,
        cwd: contentDir,
        sessionId: null,
      }),
    ).toBe(true);
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    expect(manager.getInfo(threadId)).toMatchObject({
      agent: { ...agentRef, name: 'Claude' },
      title: 'Claude Agent research',
    });
  });

  describe('a chat saved before its agent was renamed', () => {
    const agentRef = { id: 'renamed-agent', source: 'custom' } as const;
    const currentName = 'Fake renamed-agent';

    async function savedChat(title: string): Promise<{
      threadId: string;
      contentDir: string;
      localDir: string;
    }> {
      const contentDir = tmp();
      const localDir = tmp();
      writeResumableAgentEntry(localDir, agentRef.id, { FAKE_CAPS: 'resume,load' });
      const store = new ThreadPersistenceStore({ primaryDir: localDir, log });
      await store.init();
      const threadId = crypto.randomUUID();
      const info: ThreadInfo = {
        threadId,
        agent: { ...agentRef, name: 'Old Agent Name' },
        title,
        status: 'exited',
        createdAt: 1,
        lastActivityAt: 1,
        modes: null,
        configOptions: null,
        lastSeq: -1,
        archived: true,
      };
      expect(
        await store.writeMeta(threadId, {
          version: 1,
          info,
          agentRef,
          cwd: contentDir,
          sessionId: 'sess-fixed',
        }),
      ).toBe(true);
      return { threadId, contentDir, localDir };
    }

    async function resumeWithPrompt(manager: AcpThreadManager, threadId: string, prompt: string) {
      await manager.resumeThread(threadId, prompt);
      await waitUntil(
        () =>
          manager.getInfo(threadId)?.status === 'ready' && !internals(manager).turnActive(threadId),
        15_000,
        'resumed turn ended',
      );
      return manager.getInfo(threadId);
    }

    test('takes its title from the first prompt while it still has the old agent name as its title', async () => {
      const { threadId, contentDir, localDir } = await savedChat('Old Agent Name');
      const manager = makeManager(contentDir, localDir);
      await manager.init();

      const info = await resumeWithPrompt(manager, threadId, 'Plan the roadmap review');

      expect(info).toMatchObject({
        agent: { ...agentRef, name: currentName },
        title: 'Plan the roadmap review',
      });
    }, 45_000);

    test('keeps a title the person chose that matches the new agent name', async () => {
      const { threadId, contentDir, localDir } = await savedChat(currentName);
      const manager = makeManager(contentDir, localDir);
      await manager.init();

      const info = await resumeWithPrompt(manager, threadId, 'Plan the roadmap review');

      expect(info).toMatchObject({
        agent: { ...agentRef, name: currentName },
        title: currentName,
      });
    }, 45_000);

    test('still takes its title from the first prompt after a reopen saved the new agent name', async () => {
      const { threadId, contentDir, localDir } = await savedChat('Old Agent Name');
      const first = makeManager(contentDir, localDir);
      await first.init();
      await first.resumeThread(threadId);
      await waitUntil(() => first.getInfo(threadId)?.status === 'ready', 15_000, 'reopened');
      await first.closeThread(threadId);
      await first.destroy();
      const saved = JSON.parse(
        readFileSync(join(localDir, 'threads', `${threadId}.meta.json`), 'utf8'),
      ) as { info: ThreadInfo };
      expect(saved.info).toMatchObject({
        agent: { name: currentName },
        title: 'Old Agent Name',
      });

      const next = makeManager(contentDir, localDir);
      await next.init();
      const info = await resumeWithPrompt(next, threadId, 'Plan the roadmap review');

      expect(info?.title).toBe('Plan the roadmap review');
    }, 45_000);

    test.skipIf(process.platform === 'win32')(
      'a Claude chat still titled Claude Agent takes its title from the first prompt',
      async () => {
        const contentDir = tmp();
        const localDir = tmp();
        const binDir = tmp();
        writeRequestingRegistryAgent(binDir, 'finish();', { resumable: true });
        const claudeRef = { id: 'claude-acp', source: 'registry' } as const;
        const store = new ThreadPersistenceStore({ primaryDir: localDir, log });
        await store.init();
        const threadId = crypto.randomUUID();
        const info: ThreadInfo = {
          threadId,
          agent: { ...claudeRef, name: 'Claude Agent' },
          title: 'Claude Agent',
          status: 'exited',
          createdAt: 1,
          lastActivityAt: 1,
          modes: null,
          configOptions: null,
          lastSeq: -1,
          archived: true,
        };
        expect(
          await store.writeMeta(threadId, {
            version: 1,
            info,
            agentRef: claudeRef,
            cwd: contentDir,
            sessionId: 'sess-1',
          }),
        ).toBe(true);
        const manager = registryManagerFor(claudeRef.id, contentDir, localDir, binDir);
        await manager.init();
        expect(manager.getInfo(threadId)).toMatchObject({
          agent: { ...claudeRef, name: 'Claude' },
          title: 'Claude Agent',
        });

        const resumed = await resumeWithPrompt(manager, threadId, 'Plan the roadmap review');

        expect(resumed?.title).toBe('Plan the roadmap review');
      },
      45_000,
    );
  });

  test('close archives the transcript; a new manager rehydrates and replays it from disk', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume,load' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'hello there');
    const liveEvents: Collected = [];
    await manager.subscribe(threadId, 0, collector(liveEvents));
    await manager.closeThread(threadId);

    const archivedInfo = manager.listThreads().find((t) => t.threadId === threadId);
    expect(archivedInfo?.archived).toBe(true);
    expect(archivedInfo?.status).toBe('exited');
    expect(archivedInfo?.title).toBe('hello there');

    const manager2 = makeManager(contentDir, localDir);
    await manager2.init();
    const rehydrated = manager2.listThreads().find((t) => t.threadId === threadId);
    expect(rehydrated?.archived).toBe(true);
    expect(rehydrated?.title).toBe('hello there');
    const replayed: Collected = [];
    await manager2.subscribe(threadId, 0, collector(replayed));
    expect(replayed.length).toBeGreaterThanOrEqual(liveEvents.length);
    expect(replayed.map((e) => e.seq)).toEqual(replayed.map((_, i) => i));
    expect(kinds(replayed)).toContain('user_message');
    expect(agentChunks(replayed)).toContain(notedEcho(localDir, 'hello there'));
  }, 45_000);

  test('a first message whose start a host crash cut short replays as not sent after the restart', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-crashed-start', { FAKE_CAPS: 'resume,load' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-crashed-start', 'hello there');
    await manager.closeThread(threadId);
    const cutShort: ThreadEvent[] = [
      { kind: 'status', status: 'spawning', ts: 1 },
      { kind: 'user_message', content: 'hello there', beforeReady: true, ts: 2 },
    ];
    writeFileSync(
      join(localDir, 'threads', `${threadId}.ndjson`),
      cutShort.map((event) => `${JSON.stringify(event)}\n`).join(''),
    );

    const restarted = makeManager(contentDir, localDir);
    await restarted.init();
    const replayed: Collected = [];
    await restarted.subscribe(threadId, 0, collector(replayed));
    expect(replayed.map(({ event }) => event)).toEqual([
      ...cutShort,
      { kind: 'status', status: 'exited', ts: expect.any(Number) },
    ]);
    await restarted.destroy();

    const again = makeManager(contentDir, localDir);
    await again.init();
    const replayedAgain: Collected = [];
    await again.subscribe(threadId, 0, collector(replayedAgain));
    expect(kinds(replayedAgain)).toEqual(['status', 'user_message', 'status']);
  }, 45_000);

  test('a first message whose turn started before a host crash replays as it was after the restart', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-crashed-turn', { FAKE_CAPS: 'resume,load' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-crashed-turn', 'hello there');
    await manager.closeThread(threadId);
    const cutMidTurn: ThreadEvent[] = [
      { kind: 'status', status: 'spawning', ts: 1 },
      { kind: 'user_message', content: 'hello there', beforeReady: true, ts: 2 },
      { kind: 'status', status: 'ready', ts: 3 },
      { kind: 'turn_started', ts: 4 },
    ];
    writeFileSync(
      join(localDir, 'threads', `${threadId}.ndjson`),
      cutMidTurn.map((event) => `${JSON.stringify(event)}\n`).join(''),
    );

    const restarted = makeManager(contentDir, localDir);
    await restarted.init();
    const replayed: Collected = [];
    await restarted.subscribe(threadId, 0, collector(replayed));
    expect(replayed.map(({ event }) => event)).toEqual(cutMidTurn);
    await restarted.destroy();
  }, 45_000);

  test('a turn a host crash left open ends at its last saved event when the chat resumes', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-crashed-resume', { FAKE_CAPS: 'resume,load' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-crashed-resume', 'hello there');
    await manager.closeThread(threadId);
    const cutMidTurn: ThreadEvent[] = [
      { kind: 'status', status: 'spawning', ts: 1 },
      { kind: 'user_message', content: 'hello there', beforeReady: true, ts: 2 },
      { kind: 'status', status: 'ready', ts: 3 },
      { kind: 'turn_started', ts: 4 },
      {
        kind: 'session_update',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'half an answer' },
        },
        ts: 5,
      },
    ];
    writeFileSync(
      join(localDir, 'threads', `${threadId}.ndjson`),
      cutMidTurn.map((event) => `${JSON.stringify(event)}\n`).join(''),
    );

    const restarted = makeManager(contentDir, localDir);
    await restarted.init();
    await restarted.resumeThread(threadId, 'carry on');
    await waitUntil(
      () =>
        restarted.getInfo(threadId)?.status === 'ready' &&
        !internals(restarted).turnActive(threadId),
      15_000,
      'resumed turn ended',
    );
    const replayed: Collected = [];
    await restarted.subscribe(threadId, 0, collector(replayed));
    const stored = replayed.map(({ event }) => event);
    expect(stored.slice(0, cutMidTurn.length)).toEqual(cutMidTurn);
    expect(stored[cutMidTurn.length]).toEqual({
      kind: 'turn_ended',
      stopReason: 'cancelled',
      ts: 5,
    });
  }, 45_000);

  test('a turn a host crash left open with an unreadable last entry ends when the chat resumes', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-crashed-garbled', { FAKE_CAPS: 'resume,load' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-crashed-garbled', 'hello there');
    await manager.closeThread(threadId);
    const readable: ThreadEvent[] = [
      { kind: 'status', status: 'spawning', ts: 1 },
      { kind: 'user_message', content: 'hello there', beforeReady: true, ts: 2 },
      { kind: 'status', status: 'ready', ts: 3 },
      { kind: 'turn_started', ts: 4 },
    ];
    const tornThenRenamed = `{"kind":"session_update","update":{"sessionUpdate":"agent_mes${JSON.stringify({ kind: 'title_changed', title: 'Renamed', ts: 6 })}`;
    writeFileSync(
      join(localDir, 'threads', `${threadId}.ndjson`),
      `${readable.map((event) => `${JSON.stringify(event)}\n`).join('')}${tornThenRenamed}\n`,
    );

    const restarted = makeManager(contentDir, localDir);
    await restarted.init();
    const resumedAt = Date.now();
    await restarted.resumeThread(threadId, 'carry on');
    await waitUntil(
      () =>
        restarted.getInfo(threadId)?.status === 'ready' &&
        !internals(restarted).turnActive(threadId),
      15_000,
      'resumed turn ended',
    );
    const replayed: Collected = [];
    await restarted.subscribe(threadId, 0, collector(replayed));
    const stored = replayed.map(({ event }) => event);
    expect(stored.slice(0, readable.length + 1)).toEqual([
      ...readable,
      { kind: 'agent_stderr', line: '[unreadable log entry]', ts: 0 },
    ]);
    const ended = stored[readable.length + 1];
    expect(ended).toMatchObject({ kind: 'turn_ended', stopReason: 'cancelled' });
    expect(ended?.ts).toBeGreaterThanOrEqual(resumedAt);
  }, 45_000);

  test('the host environment note written for a thread at its creation follows the ACP note on the first prompt only', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-noted', { FAKE_CAPS: 'resume,load' });
    const prepared = new Map<string, string>();
    const notedAgents: string[] = [];
    const manager = makeManager(contentDir, localDir, {
      onThreadCreate: (_agent, threadId) => {
        prepared.set(threadId, `Thread ${threadId} is about wine.`);
        return undefined;
      },
      environmentNote: (threadId, agentId) => {
        notedAgents.push(agentId);
        return prepared.get(threadId);
      },
    });
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-noted', 'hi');
    manager.sendPrompt(threadId, 'again');
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 15_000, 'turn ended');
    const events: Collected = [];
    await manager.subscribe(threadId, 0, collector(events));
    const [first, second] = agentChunks(events);
    expect(first?.startsWith(`echo:${ACP_ENVIRONMENT_NOTE}\n\n`)).toBe(true);
    expect(first?.endsWith(`\n\nThread ${threadId} is about wine.\n\nhi`)).toBe(true);
    expect(second).toBe('echo:again');
    expect(notedAgents).toEqual(['fake-noted']);
  }, 45_000);

  test('the host hears of every message the agent is sent, not of one that waits its turn', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-heard', { FAKE_CAPS: 'resume,load' });
    const onPromptSent = vi.fn();
    const manager = makeManager(contentDir, localDir, { onPromptSent });
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-heard', 'hi');
    expect(onPromptSent).toHaveBeenCalledTimes(1);
    manager.sendPrompt(threadId, 'again');
    manager.sendPrompt(threadId, 'later');
    expect(manager.getInfo(threadId)?.queue).toHaveLength(1);
    expect(onPromptSent).toHaveBeenCalledTimes(2);
    await waitUntil(() => onPromptSent.mock.calls.length === 3, 15_000, 'queued message sent');
  }, 45_000);

  test('brain skill reminders follow the current catalogue on every prompt', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-skills', { FAKE_CAPS: 'resume,load' });
    let reminder = 'Project skills: speak-spanish';
    const manager = makeManager(contentDir, localDir, {
      projectSkillReminder: () => reminder,
    });
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-skills', 'hi');
    reminder = 'Project skills: speak-french';
    manager.sendPrompt(threadId, 'again');
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 15_000, 'turn ended');
    const events: Collected = [];
    await manager.subscribe(threadId, 0, collector(events));
    const [first, second] = agentChunks(events);
    expect(first).toContain('Project skills: speak-spanish');
    expect(first).toContain('hi');
    expect(second).toBe('echo:Project skills: speak-french\n\nagain');
  }, 45_000);

  test('the time spent preparing a thread workspace is logged with the thread it delayed', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-prepare', { FAKE_CAPS: 'resume,load' });
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const manager = makeManager(contentDir, localDir, {
      log: capturingLog(lines),
      onThreadCreate: async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return undefined;
      },
    });
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-prepare', 'hi');
    const prepared = lines.find((line) => line.msg === '[acp-threads] thread workspace prepared');
    expect(prepared?.obj).toMatchObject({ threadId, agentId: 'fake-prepare' });
    expect(prepared?.obj.msPreparing).toBeGreaterThanOrEqual(200);
  }, 45_000);

  test('separate sessions get separate workspaces and clean them on close', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-workspaces', { FAKE_CAPS: 'resume,load' });
    const removed: string[] = [];
    const manager = makeManager(contentDir, localDir, {
      onThreadCreate: (_agent, threadId) => {
        const cwd = join(contentDir, threadId);
        mkdirSync(cwd);
        return cwd;
      },
      onSessionEnd: (_threadId, cwd) => {
        removed.push(cwd);
        rmSync(cwd, { recursive: true });
      },
    });
    await manager.init();
    const first = await runOneTurn(manager, 'fake-workspaces', 'first');
    const second = await runOneTurn(manager, 'fake-workspaces', 'second');
    const firstCwd = internals(manager).cwd(first);
    const secondCwd = internals(manager).cwd(second);
    if (!firstCwd || !secondCwd) throw new Error('missing thread workspace');
    expect(firstCwd).toBe(join(contentDir, first));
    expect(secondCwd).toBe(join(contentDir, second));
    expect(firstCwd).not.toBe(secondCwd);
    await manager.closeThread(first);
    expect(removed).toEqual([firstCwd]);
    expect(existsSync(firstCwd)).toBe(false);
    expect(existsSync(secondCwd)).toBe(true);
    await manager.resumeThread(first);
    await waitUntil(() => manager.getInfo(first)?.status === 'ready', 15_000, 'agent resumed');
    expect(internals(manager).cwd(first)).toBe(firstCwd);
    expect(existsSync(firstCwd)).toBe(true);
    await manager.closeThread(first);
    expect(existsSync(firstCwd)).toBe(false);
  }, 45_000);

  test('a resume the agent refuses in a moved workspace keeps the cwd the chat was saved with', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-moved', { FAKE_CAPS: 'load' });
    let root = join(contentDir, 'before');
    const ended: string[] = [];
    const manager = makeManager(contentDir, localDir, {
      onThreadCreate: (_agent, threadId) => {
        const cwd = join(root, threadId);
        mkdirSync(cwd, { recursive: true });
        return cwd;
      },
      onSessionEnd: (_threadId, cwd) => {
        ended.push(cwd);
      },
    });
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-moved', 'first message');
    await manager.closeThread(threadId);
    const savedCwd = () =>
      (
        JSON.parse(readFileSync(join(localDir, 'threads', `${threadId}.meta.json`), 'utf8')) as {
          cwd: string;
        }
      ).cwd;
    const before = join(root, threadId);
    expect(savedCwd()).toBe(before);

    root = join(contentDir, 'after');
    const after = join(root, threadId);
    writeResumableAgentEntry(localDir, 'fake-moved', { FAKE_CAPS: 'load', FAIL_LOAD: '1' });
    await expect(manager.resumeThread(threadId)).rejects.toMatchObject({
      code: 'resume-unsupported',
    });
    expect(savedCwd()).toBe(before);
    expect(internals(manager).cwd(threadId)).toBe(before);
    expect(ended).toEqual([before, after]);

    writeResumableAgentEntry(localDir, 'fake-moved', { FAKE_CAPS: 'load' });
    await manager.resumeThread(threadId);
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 15_000, 'agent resumed');
    await internals(manager).persisted(threadId);
    expect(savedCwd()).toBe(after);
  }, 45_000);

  test('a declined resume that fails after moving to a scratch folder keeps the cwd the chat was saved with', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const brainDir = join(contentDir, 'brain');
    const scratch = join(contentDir, 'scratch');
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(scratch, { recursive: true });
    writeResumableAgentEntry(localDir, 'fake-moved', { FAKE_CAPS: 'load' });
    let declined = false;
    const manager = makeManager(contentDir, localDir, {
      onThreadCreate: () => brainDir,
      checkProjectConfig: async () =>
        declined
          ? {
              brainId: 'brain-1',
              brainName: 'Notes',
              shared: false,
              found: ['.mcp.json'],
              complete: true,
              saved: 'declined',
              safeMode: async () => ({ scratch }),
            }
          : null,
    });
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-moved', 'first message');
    await manager.closeThread(threadId);
    const savedCwd = () =>
      (
        JSON.parse(readFileSync(join(localDir, 'threads', `${threadId}.meta.json`), 'utf8')) as {
          cwd: string;
        }
      ).cwd;
    expect(savedCwd()).toBe(brainDir);

    declined = true;
    writeResumableAgentEntry(localDir, 'fake-moved', { FAKE_CAPS: 'load', FAIL_LOAD: '1' });
    await expect(manager.resumeThread(threadId)).rejects.toMatchObject({
      code: 'resume-unsupported',
    });
    expect(savedCwd()).toBe(brainDir);
    expect(internals(manager).cwd(threadId)).toBe(brainDir);
  }, 45_000);

  test('a declined resume that runs out of time restoring settings in a scratch folder keeps the cwd the chat was saved with', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const brainDir = join(contentDir, 'brain');
    const scratch = join(contentDir, 'scratch');
    const hangFile = join(localDir, 'hang');
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(scratch, { recursive: true });
    const agentEnv = {
      FAKE_CAPS: 'resume',
      FAKE_CONFIG: '1',
      FAKE_HANG_METHOD: 'session/set_config_option',
      FAKE_HANG_FILE: hangFile,
    };
    writeResumableAgentEntry(localDir, 'fake-moved', agentEnv);
    let declined = false;
    const manager = makeManager(contentDir, localDir, {
      handshakeTimeoutMs: 30_000,
      retryReplyWithinMs: 2_000,
      onThreadCreate: () => brainDir,
      checkProjectConfig: async () =>
        declined
          ? {
              brainId: 'brain-1',
              brainName: 'Notes',
              shared: false,
              found: ['.mcp.json'],
              complete: true,
              saved: 'declined',
              safeMode: async () => ({ scratch }),
            }
          : null,
    });
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-moved', 'first message');
    await manager.closeThread(threadId);
    await manager.setConfigOption(threadId, 'model', 'opus');
    const savedCwd = () =>
      (
        JSON.parse(readFileSync(join(localDir, 'threads', `${threadId}.meta.json`), 'utf8')) as {
          cwd: string;
        }
      ).cwd;
    expect(savedCwd()).toBe(brainDir);

    declined = true;
    writeFileSync(hangFile, 'hang');
    await expect(manager.resumeThread(threadId)).rejects.toMatchObject({ code: 'spawn-failed' });
    expect(readFileSync(`${hangFile}.received`, 'utf8').trim().split('\n')).toContain(
      'session/set_config_option',
    );
    expect(savedCwd()).toBe(brainDir);
    expect(internals(manager).cwd(threadId)).toBe(brainDir);
  }, 45_000);

  test('closing a never-prompted thread discards it instead of archiving', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeExampleAgentEntry(localDir);
    const manager = makeManager(contentDir, localDir);
    await manager.init();

    const info = await manager.createThread({ agent: { source: 'custom', id: 'example' } });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      15_000,
      'agent ready',
    );
    await manager.closeThread(info.threadId);

    expect(manager.listThreads().find((t) => t.threadId === info.threadId)).toBeUndefined();
    const manager2 = makeManager(contentDir, localDir);
    await manager2.init();
    expect(manager2.listThreads().find((t) => t.threadId === info.threadId)).toBeUndefined();
  }, 45_000);

  test('a manual rename survives archive + rehydration; adoption strips prompt filler', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume,load' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'please update the roadmap');
    expect(manager.getInfo(threadId)?.title).toBe('Update the roadmap');

    await manager.closeThread(threadId);
    const lastActivityAt = manager.getInfo(threadId)?.lastActivityAt;
    await manager.renameThread(threadId, 'Q3 roadmap thread');
    expect(manager.getInfo(threadId)?.title).toBe('Q3 roadmap thread');
    expect(manager.getInfo(threadId)?.lastActivityAt).toBe(lastActivityAt);

    const manager2 = makeManager(contentDir, localDir);
    await manager2.init();
    const rehydrated = manager2.listThreads().find((t) => t.threadId === threadId);
    expect(rehydrated?.title).toBe('Q3 roadmap thread');
    expect(rehydrated?.lastActivityAt).toBe(lastActivityAt);
    const replayed: Collected = [];
    await manager2.subscribe(threadId, 0, collector(replayed));
    expect(replayed.map((e) => e.seq)).toEqual(replayed.map((_, i) => i));
    expect(
      replayed.some(
        (e) => e.event.kind === 'title_changed' && e.event.title === 'Q3 roadmap thread',
      ),
    ).toBe(true);
  }, 45_000);

  test('launch title derives from titleHint, not the composed prompt preamble', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeExampleAgentEntry(localDir);
    const manager = makeManager(contentDir, localDir);
    await manager.init();

    const info = await manager.createThread({
      agent: { source: 'custom', id: 'example' },
      titleHint: 'Fix the login redirect',
    });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      15_000,
      'agent ready',
    );

    manager.sendPrompt(
      info.threadId,
      "You're an agent working inside OpenKnowledge, with its MCP tools available to you. Here's what I'd like to do:\n\n> Fix the login redirect",
    );
    await waitUntil(
      () => manager.getInfo(info.threadId)?.title !== info.agent.name,
      15_000,
      'title adopted',
    );
    expect(manager.getInfo(info.threadId)?.title).toBe('Fix the login redirect');
  }, 45_000);

  async function resumeWithConfig(reportOnResume: boolean): Promise<void> {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', {
      FAKE_CAPS: 'resume,load',
      FAKE_CONFIG: '1',
      ...(reportOnResume ? {} : { FAKE_CONFIG_ON_RESUME: '0' }),
    });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'first message');

    manager.setConfigOption(threadId, 'model', 'opus');
    await waitUntil(
      () => manager.getInfo(threadId)?.configOptions?.[0]?.currentValue === 'opus',
      15_000,
      'model applied before archive',
    );
    const beforeArchive = manager.getInfo(threadId)?.configOptions?.[0];

    await manager.closeThread(threadId);
    expect(manager.getInfo(threadId)?.archived).toBe(true);
    await manager.resumeThread(threadId);
    await waitUntil(
      () => manager.getInfo(threadId)?.status === 'ready',
      15_000,
      'resumed thread ready',
    );

    const afterResume = manager.getInfo(threadId)?.configOptions?.[0];
    expect(afterResume?.currentValue).toBe('opus');
    expect(afterResume?.name).not.toBe(beforeArchive?.name);

    await manager.closeThread(threadId);
  }

  test('resume re-applies the thread settled config when the agent reports it', async () => {
    await resumeWithConfig(true);
  }, 45_000);

  test('a settings change answers whether the agent took the picked value', async () => {
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', {
      FAKE_CAPS: 'resume,load',
      FAKE_CONFIG: '1',
      FAKE_MODES: 'ask,plan',
    });
    const manager = makeManager(tmp(), localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'first message');

    await expect(manager.setConfigOption(threadId, 'model', 'opus')).resolves.toBe(true);
    await expect(manager.setConfigOption(threadId, 'effort', 'high')).resolves.toBe(false);
    await expect(manager.setMode(threadId, 'plan')).resolves.toBe(true);
    await expect(manager.setMode(threadId, 'yolo')).rejects.toMatchObject({
      code: 'not-ready',
      message: 'unknown mode',
    });

    await manager.closeThread(threadId);
  }, 45_000);

  test('resume re-applies the thread settled config when the agent reports none', async () => {
    await resumeWithConfig(false);
  }, 45_000);

  test('resume restores a remembered thought level that only appears once the remembered model and thinking are set', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableCascadingConfigAgent(localDir);
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'cascade-agent', 'first message');
    const currentValueOf = (optionId: string) =>
      manager.getInfo(threadId)?.configOptions?.find((option) => option.id === optionId)
        ?.currentValue;
    const settled: Array<[string, string | boolean]> = [
      ['model', 'opus'],
      ['thinking_enabled', true],
      ['thought_level', 'xhigh'],
    ];
    for (const [configId, value] of settled) {
      manager.setConfigOption(threadId, configId, value);
      await waitUntil(
        () => currentValueOf(configId) === value,
        15_000,
        `${configId} applied before archive`,
      );
    }

    await manager.closeThread(threadId);
    expect(manager.getInfo(threadId)?.archived).toBe(true);
    await manager.resumeThread(threadId);
    await waitUntil(
      () => manager.getInfo(threadId)?.status === 'ready',
      15_000,
      'resumed thread ready',
    );

    expect({
      model: currentValueOf('model'),
      thinking_enabled: currentValueOf('thinking_enabled'),
      thought_level: currentValueOf('thought_level'),
    }).toEqual({ model: 'opus', thinking_enabled: true, thought_level: 'xhigh' });

    await manager.closeThread(threadId);
  }, 45_000);

  async function resumeWithMode(reportOnResume: boolean): Promise<void> {
    const contentDir = tmp();
    const localDir = tmp();
    const setModeLog = join(tmp(), 'set-mode.log');
    writeResumableAgentEntry(localDir, 'fake-resume', {
      FAKE_CAPS: 'resume,load',
      FAKE_MODES: 'ask,plan',
      FAKE_LOG: setModeLog,
      ...(reportOnResume ? {} : { FAKE_CONFIG_ON_RESUME: '0' }),
    });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'first message');

    manager.setMode(threadId, 'plan');
    await waitUntil(
      () => manager.getInfo(threadId)?.modes?.currentModeId === 'plan',
      15_000,
      'mode applied before archive',
    );

    await manager.closeThread(threadId);
    writeFileSync(setModeLog, '');
    await manager.resumeThread(threadId);
    await waitUntil(
      () => manager.getInfo(threadId)?.status === 'ready',
      15_000,
      'resumed thread ready',
    );

    expect(manager.getInfo(threadId)?.modes?.currentModeId).toBe('plan');
    expect(readFileSync(setModeLog, 'utf8')).toContain('plan');

    await manager.closeThread(threadId);
  }

  test('resume re-applies the thread settled mode when the agent reports it', async () => {
    await resumeWithMode(true);
  }, 45_000);

  test('resume re-applies the thread settled mode when the agent reports none', async () => {
    await resumeWithMode(false);
  }, 45_000);

  test.each([
    { config: 'without the config of its folder', saved: 'declined', mode: 'default' },
    { config: 'with the config of its folder', saved: 'trusted', mode: 'edit' },
  ] as const)(
    'a chat whose old mode is gone and that reopens $config is in the mode $mode',
    async ({ saved, mode }) => {
      const contentDir = tmp();
      const localDir = tmp();
      const scratch = tmp();
      const agentOffers = (modes: string) =>
        writeResumableAgentEntry(localDir, 'fake-resume', {
          FAKE_CAPS: 'resume,load',
          FAKE_MODES: modes,
        });
      agentOffers('edit,default,plan');
      const manager = makeManager(contentDir, localDir, {
        checkProjectConfig: async () => ({
          brainId: 'brain-1',
          brainName: 'Team notes',
          shared: true,
          found: ['.mcp.json'],
          complete: true,
          saved,
          safeMode: async () => ({ scratch }),
        }),
      });
      await manager.init();
      const threadId = await runOneTurn(manager, 'fake-resume', 'first message');
      await manager.setMode(threadId, 'plan');
      await manager.closeThread(threadId);

      agentOffers('edit,default');
      await manager.resumeThread(threadId);
      await waitUntil(
        () => manager.getInfo(threadId)?.status === 'ready',
        15_000,
        'resumed thread ready',
      );

      expect(manager.getInfo(threadId)?.modes?.currentModeId).toBe(mode);

      await manager.closeThread(threadId);
    },
    45_000,
  );

  test.for([
    { reported: 'its modes', onResume: '1', current: 'ask', notice: { nowUsing: /^ask/i } },
    {
      reported: 'no modes',
      onResume: '0',
      current: '',
      notice: { nowUsing: undefined },
    },
  ])(
    'a reopened chat whose agent refuses its mode and reports $reported says so and does not show that mode',
    { timeout: 45_000 },
    async ({ onResume, current, notice }) => {
      const localDir = tmp();
      const agent = { FAKE_CAPS: 'resume', FAKE_MODES: 'ask,plan' };
      writeResumableAgentEntry(localDir, 'fake-resume', agent);
      const manager = makeManager(tmp(), localDir);
      await manager.init();
      const threadId = await runOneTurn(manager, 'fake-resume', 'first message');
      await manager.setMode(threadId, 'plan');
      await manager.closeThread(threadId);

      writeResumableAgentEntry(localDir, 'fake-resume', {
        ...agent,
        FAKE_CONFIG_ON_RESUME: onResume,
        FAKE_REFUSED_MODE: 'plan',
      });
      const reopened = await manager.resumeThread(threadId);
      expect(reopened.modes?.currentModeId).toBe(current);
      expect(reopened.modes?.availableModes.map(({ id }) => id)).toEqual(['ask', 'plan']);
      const [stale, ...others] = reopened.newChatSettingsStale ?? [];
      expect(others).toEqual([]);
      expect(stale).toMatchObject({ kind: 'mode', saved: 'plan' });
      const nowUsing = stale?.kind === 'mode' ? stale.nowUsing : undefined;
      if (notice.nowUsing === undefined) expect(nowUsing).toBeUndefined();
      else expect(nowUsing).toMatch(notice.nowUsing);
    },
  );

  test('a mode pick on an archived thread is kept and applied by the resume', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const setModeLog = join(tmp(), 'set-mode.log');
    writeResumableAgentEntry(localDir, 'fake-resume', {
      FAKE_CAPS: 'resume,load',
      FAKE_MODES: 'ask,plan',
      FAKE_LOG: setModeLog,
    });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'first message');
    await manager.closeThread(threadId);
    writeFileSync(setModeLog, '');

    await manager.setMode(threadId, 'plan');
    expect(manager.getInfo(threadId)?.modes?.currentModeId).toBe('plan');
    expect(readFileSync(setModeLog, 'utf8')).toBe('');
    expect(() => manager.setMode(threadId, 'nope')).toThrow();
    expect(manager.getInfo(threadId)?.modes?.currentModeId).toBe('plan');

    await manager.resumeThread(threadId);
    await waitUntil(
      () => manager.getInfo(threadId)?.status === 'ready',
      15_000,
      'resumed thread ready',
    );
    expect(readFileSync(setModeLog, 'utf8')).toContain('plan');

    await manager.closeThread(threadId);
  }, 45_000);

  test('an archived pick whose save fails is refused, never shown, and not kept', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', {
      FAKE_CAPS: 'resume,load',
      FAKE_MODES: 'ask,plan',
      FAKE_CONFIG: '1',
    });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'first message');
    await manager.closeThread(threadId);
    const metaPath = join(localDir, 'threads', `${threadId}.meta.json`);
    const savedMeta = readFileSync(metaPath, 'utf8');
    const modeBefore = manager.getInfo(threadId)?.modes?.currentModeId;
    mkdirSync(`${metaPath}.tmp`);
    const shown: ThreadInfo[] = [];
    await manager.subscribe(threadId, 0, (frame) => {
      if (frame.op === 'info') shown.push(frame.info);
    });

    await expect(manager.setMode(threadId, 'plan')).rejects.toThrow(/could not be saved/);
    await expect(manager.setConfigOption(threadId, 'model', 'opus')).rejects.toThrow(
      /could not be saved/,
    );

    expect(manager.getInfo(threadId)?.modes?.currentModeId).toBe(modeBefore);
    expect(manager.getInfo(threadId)?.configOptions?.[0]?.currentValue).toBe('sonnet');
    expect(shown.map((info) => info.modes?.currentModeId)).not.toContain('plan');
    expect(shown.map((info) => info.configOptions?.[0]?.currentValue)).not.toContain('opus');
    expect(readFileSync(metaPath, 'utf8')).toBe(savedMeta);

    rmSync(`${metaPath}.tmp`, { recursive: true });
    await manager.setMode(threadId, 'plan');
    expect(shown.at(-1)?.modes?.currentModeId).toBe('plan');
  }, 45_000);

  test('a rename while an archived pick is saving never shows the pick its failed save refuses', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', {
      FAKE_CAPS: 'resume,load',
      FAKE_MODES: 'ask,plan',
    });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'first message');
    await manager.closeThread(threadId);
    const metaPath = join(localDir, 'threads', `${threadId}.meta.json`);
    expect(manager.getInfo(threadId)?.modes?.currentModeId).toBe('ask');
    const shown: ThreadInfo[] = [];
    await manager.subscribe(threadId, 0, (frame) => {
      if (frame.op === 'info') shown.push(frame.info);
    });
    mkdirSync(`${metaPath}.tmp`);

    const refused = manager.setMode(threadId, 'plan');
    const renaming = manager.renameThread(threadId, 'Renamed while refusing');
    await expect(refused).rejects.toThrow(/could not be saved/);
    await Promise.allSettled([renaming]);

    expect(shown.map((info) => info.title)).toContain('Renamed while refusing');
    expect(shown.map((info) => info.modes?.currentModeId)).not.toContain('plan');
    expect(manager.getInfo(threadId)?.modes?.currentModeId).toBe('ask');
    rmSync(`${metaPath}.tmp`, { recursive: true });
  }, 45_000);

  test('an archived pick is unseen until its own save lands, and saved picks survive a concurrent rename', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', {
      FAKE_CAPS: 'resume,load',
      FAKE_MODES: 'ask,plan',
      FAKE_CONFIG: '1',
    });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'first message');
    await manager.closeThread(threadId);
    const metaPath = join(localDir, 'threads', `${threadId}.meta.json`);
    const modeBefore = manager.getInfo(threadId)?.modes?.currentModeId;
    expect(modeBefore).toBe('ask');

    mkdirSync(`${metaPath}.tmp`);
    const refusedPlan = manager.setMode(threadId, 'plan');
    expect(manager.getInfo(threadId)?.modes?.currentModeId).toBe('ask');
    const refusedAsk = manager.setMode(threadId, 'ask');
    await expect(refusedPlan).rejects.toThrow(/could not be saved/);
    await expect(refusedAsk).rejects.toThrow(/could not be saved/);
    expect(manager.getInfo(threadId)?.modes?.currentModeId).toBe('ask');
    rmSync(`${metaPath}.tmp`, { recursive: true });

    const onDisk = () => JSON.parse(readFileSync(metaPath, 'utf8')).info as ThreadInfo;
    const savingPlan = manager.setMode(threadId, 'plan');
    const savingModel = manager.setConfigOption(threadId, 'model', 'opus');
    expect(manager.getInfo(threadId)?.modes?.currentModeId).toBe('ask');
    expect(manager.getInfo(threadId)?.configOptions?.[0]?.currentValue).toBe('sonnet');
    await Promise.all([savingPlan, savingModel]);
    expect(manager.getInfo(threadId)?.modes?.currentModeId).toBe('plan');
    expect(manager.getInfo(threadId)?.configOptions?.[0]?.currentValue).toBe('opus');
    expect(onDisk().modes?.currentModeId).toBe('plan');
    expect(onDisk().configOptions?.[0]?.currentValue).toBe('opus');

    const savingAsk = manager.setMode(threadId, 'ask');
    const renaming = manager.renameThread(threadId, 'Renamed while saving');
    await Promise.all([savingAsk, renaming]);
    await waitUntil(
      () => onDisk().modes?.currentModeId === 'ask' && onDisk().title === 'Renamed while saving',
      5_000,
      'the saved pick and the rename on disk',
    );
  }, 45_000);

  test('a pick mid-resume is refused rather than sent at a half-open session', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', {
      FAKE_CAPS: 'resume,load',
      FAKE_CONFIG: '1',
      FAKE_RESUME_DELAY_MS: '2000',
    });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'first message');
    await manager.closeThread(threadId);

    const resuming = manager.resumeThread(threadId);
    await waitUntil(
      () => manager.getInfo(threadId)?.archived === false,
      15_000,
      'resume past the archived flip',
    );
    expect(() => manager.setConfigOption(threadId, 'model', 'opus')).toThrow(/still resuming/);
    expect(() => manager.setMode(threadId, 'plan')).toThrow(/still resuming/);

    await resuming;
    await manager.closeThread(threadId);
  }, 45_000);

  test('a config pick on an archived thread is kept and applied by the resume', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', {
      FAKE_CAPS: 'resume,load',
      FAKE_CONFIG: '1',
    });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'first message');
    await manager.closeThread(threadId);
    expect(manager.getInfo(threadId)?.archived).toBe(true);
    const beforePick = manager.getInfo(threadId)?.configOptions?.[0];
    expect(beforePick?.currentValue).toBe('sonnet');

    await manager.setConfigOption(threadId, 'model', 'opus');
    expect(manager.getInfo(threadId)?.configOptions?.[0]?.currentValue).toBe('opus');

    await manager.resumeThread(threadId);
    await waitUntil(
      () => manager.getInfo(threadId)?.status === 'ready',
      15_000,
      'resumed thread ready',
    );
    const afterResume = manager.getInfo(threadId)?.configOptions?.[0];
    expect(afterResume?.currentValue).toBe('opus');
    expect(afterResume?.name).not.toBe(beforePick?.name);

    await manager.closeThread(threadId);
  }, 45_000);

  test('a config update sent in one write with the session/new reply is kept', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'eager-new', {
      FAKE_CAPS: 'resume',
      FAKE_CONFIG: '1',
      FAKE_MODEL_AFTER_OPEN: 'opus',
    });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'eager-new' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    await waitUntil(
      () => manager.getInfo(info.threadId)?.configOptions?.[0]?.currentValue === 'opus',
      5_000,
      'the update to replace the value of the reply',
    );
    expect(manager.getInfo(info.threadId)?.configOptions?.[0]?.currentValue).toBe('opus');

    await manager.closeThread(info.threadId);
  }, 45_000);

  test('a resume restores the saved model when the agent publishes its own in one write with the reply', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'eager-resume', { FAKE_CAPS: 'resume', FAKE_CONFIG: '1' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'eager-resume', 'first message');
    const publishedAfterOpen: unknown[] = [];
    await manager.subscribe(threadId, 0, (frame) => {
      if (frame.op !== 'info') return;
      const model = frame.info.configOptions?.[0];
      if (model?.description === 'published after the open reply')
        publishedAfterOpen.push(model.currentValue);
    });
    expect(await manager.setConfigOption(threadId, 'model', 'opus')).toBe(true);
    await manager.closeThread(threadId);
    expect(manager.getInfo(threadId)?.configOptions?.[0]?.currentValue).toBe('opus');
    writeResumableAgentEntry(localDir, 'eager-resume', {
      FAKE_CAPS: 'resume',
      FAKE_CONFIG: '1',
      FAKE_MODEL_AFTER_OPEN: 'sonnet',
    });

    const resumed = await manager.resumeThread(threadId);

    expect(publishedAfterOpen).toEqual(['sonnet']);
    expect(resumed.status).toBe('ready');
    expect(resumed.configOptions?.[0]?.currentValue).toBe('opus');
    expect(manager.getInfo(threadId)?.configOptions?.[0]?.currentValue).toBe('opus');

    await manager.closeThread(threadId);
  }, 45_000);

  test('a prompt sent on the first config announcement of a new chat starts after the chat is ready', async () => {
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'announced-config', {
      FAKE_CAPS: 'resume',
      FAKE_CONFIG: '1',
    });
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const chat: { threadId: string | null; prompted: boolean } = {
      threadId: null,
      prompted: false,
    };
    const manager: AcpThreadManager = makeManager(tmp(), localDir, {
      log: capturingLog(lines),
      onThreadsChanged: () => {
        const { threadId } = chat;
        if (threadId === null || chat.prompted) return;
        if (manager.getInfo(threadId)?.configOptions == null) return;
        chat.prompted = true;
        queueMicrotask(() => manager.sendPrompt(threadId, 'first question'));
      },
    });
    await manager.init();
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'announced-config' },
    });
    chat.threadId = info.threadId;
    const statuses: StatusEvent[] = [];
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(
      () =>
        lines.some(
          (line) => line.obj.event === 'acp.turn.transition' && line.obj.trigger === 'settled',
        ),
      15_000,
      'the turn of the announced prompt to end',
    );
    await waitUntil(
      () =>
        statuses.some((event) => event.status === 'running') && statuses.at(-1)?.status === 'ready',
      5_000,
      `the statuses of the turn to reach the subscriber; got ${JSON.stringify(statuses.map((event) => event.status))}`,
    );

    expect(statuses.map((event) => event.status).slice(-3)).toEqual(['ready', 'running', 'ready']);

    await manager.closeThread(info.threadId);
  }, 45_000);

  test('a prompt sent on the ready announcement of a resumed chat is accepted', async () => {
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'resume-then-prompt', { FAKE_CAPS: 'resume' });
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const chat: { resuming: string | null; prompted: boolean; refusal: unknown } = {
      resuming: null,
      prompted: false,
      refusal: null,
    };
    const manager: AcpThreadManager = makeManager(tmp(), localDir, {
      log: capturingLog(lines),
      onThreadsChanged: () => {
        const threadId = chat.resuming;
        if (threadId === null || chat.prompted) return;
        if (manager.getInfo(threadId)?.status !== 'ready') return;
        chat.prompted = true;
        queueMicrotask(() => {
          try {
            manager.sendPrompt(threadId, 'after the reopen');
          } catch (err) {
            chat.refusal = err;
          }
        });
      },
    });
    await manager.init();
    const threadId = await runOneTurn(manager, 'resume-then-prompt', 'first message');
    await manager.closeThread(threadId);
    const turnsStarted = (): number =>
      lines.filter(
        (line) => line.obj.event === 'acp.turn.transition' && line.obj.trigger === 'started',
      ).length;
    const turnsBeforeResume = turnsStarted();
    chat.resuming = threadId;

    await manager.resumeThread(threadId);

    expect(chat.prompted).toBe(true);
    expect(chat.refusal).toBeNull();
    await waitUntil(
      () => turnsStarted() === turnsBeforeResume + 1,
      5_000,
      'the turn of the prompt sent on the ready announcement',
    );

    await manager.closeThread(threadId);
  }, 45_000);

  test('the open timeline of a resumed chat with nothing to restore times the session request', async () => {
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'plain-resume', { FAKE_CAPS: 'resume' });
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const manager = makeManager(tmp(), localDir, { log: capturingLog(lines) });
    await manager.init();
    const threadId = await runOneTurn(manager, 'plain-resume', 'first message');
    await manager.closeThread(threadId);

    await manager.resumeThread(threadId);

    const timeline = lines.find(
      (line) => line.msg.includes('agent open timeline') && line.obj.openKind === 'resume',
    );
    expect(timeline?.obj.status).toBe('ready');
    expect(timeline?.obj.steps).toHaveProperty('session');

    await manager.closeThread(threadId);
  }, 45_000);

  function tracedManager(
    contentDir: string,
    localDir: string,
    extra?: Parameters<typeof makeManager>[2],
  ): { manager: AcpThreadManager; opens: SettledOpen[] } {
    const opens: SettledOpen[] = [];
    let tick = 0;
    const manager = makeManager(contentDir, localDir, {
      ...extra,
      openClock: () => {
        tick += 1;
        return tick;
      },
      onOpenSettled: (open) => opens.push(open),
    });
    return { manager, opens };
  }

  function spanOf(open: SettledOpen, step: OpenStep): OpenSpan {
    const [span, ...repeats] = open.spans.filter((candidate) => candidate.step === step);
    if (span === undefined || repeats.length > 0)
      throw new Error(
        `expected one ${step} span, found ${span === undefined ? 0 : repeats.length + 1}`,
      );
    return span;
  }

  const OPEN_WAIT_MS = 15_000;
  const endOf = (span: OpenSpan): number => span.startMs + span.ms;
  const overlap = (a: OpenSpan, b: OpenSpan): boolean =>
    a.startMs < endOf(b) && b.startMs < endOf(a);

  test('the open timeline of a new chat starts its host steps beside the launch check and stages the skill while the agent starts', async () => {
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'traced-new', {});
    const { manager, opens } = tracedManager(tmp(), localDir, {
      resolveCloudMcp: async () => null,
      agentCapabilities: (agentId) =>
        agentId !== 'traced-new'
          ? {}
          : {
              modelCatalog: async () => ({
                reason: null,
                candidates: [{ value: 'sonnet', contextChoices: [272_000] }] as never,
              }),
              contextWindowLaunchEnv: (env) => env,
            },
    });
    await manager.init();
    let threadId: string | undefined;
    const agentRunning = () => threadId !== undefined && internals(manager).child(threadId) != null;
    const stageBrainSkill = projectSkillStaging.stageBrainSkill;
    const heldTooLong: unknown[] = [];
    vi.spyOn(projectSkillStaging, 'stageBrainSkill').mockImplementation(async (options) => {
      await waitUntil(
        agentRunning,
        OPEN_WAIT_MS,
        'the agent process to start while the skill stages',
      ).catch((err: unknown) => {
        heldTooLong.push(err);
      });
      return stageBrainSkill(options);
    });

    const info = await manager.createThread({
      agent: { source: 'custom', id: 'traced-new' },
      clickLead: { msToCreateCall: 12, msToCreateFrame: 40 },
      newChatSettings: { configOptions: {}, contextWindow: 'largest' },
    });
    threadId = info.threadId;
    await waitUntil(() => opens.length === 1, 2 * OPEN_WAIT_MS, 'the settled open of the new chat');

    const [open] = opens;
    if (open === undefined) throw new Error('the new chat settled one open');
    expect(open).toMatchObject({
      threadId: info.threadId,
      openKind: 'new',
      status: 'ready',
      sessionMethod: 'session/new',
      clickLead: { msToCreateCall: 12, msToCreateFrame: 40 },
      msFromClick: 40 + open.msTotal,
    });
    expect(heldTooLong).toEqual([]);
    const launchCheck = spanOf(open, 'launchCheck');
    const agentStart = spanOf(open, 'agentStart');
    const projectSkill = spanOf(open, 'projectSkill');
    for (const step of ['projectSkill', 'modelCatalog'] as const) {
      expect.soft(spanOf(open, step).startMs, step).toBeLessThan(endOf(launchCheck));
    }
    for (const step of ['loginShellPath', 'cloudMcpWait', 'sandboxEnv', 'modelCatalog'] as const) {
      expect.soft(agentStart.startMs, step).toBeGreaterThanOrEqual(endOf(spanOf(open, step)));
    }
    expect(overlap(projectSkill, agentStart)).toBe(true);
    for (const step of ['harnessMcpProbe', 'sessionMeta'] as const) {
      expect.soft(spanOf(open, step).startMs, step).toBeLessThan(agentStart.startMs);
    }
    expect(spanOf(open, 'session').startMs).toBeGreaterThanOrEqual(
      Math.max(endOf(agentStart), endOf(projectSkill), endOf(spanOf(open, 'sessionMeta'))),
    );
    expect(manager.getInfo(info.threadId)?.contextWindow).toBe(272_000);

    await manager.closeThread(info.threadId);
  }, 45_000);

  test('the open timeline of a chat reopened by session/load after a host restart holds its saved log, its session request and its quiet wait in order', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'traced-load', { FAKE_CAPS: 'load' });
    const firstHost = makeManager(contentDir, localDir);
    await firstHost.init();
    const threadId = await runOneTurn(firstHost, 'traced-load', 'first message');
    await firstHost.closeThread(threadId);
    const { manager, opens } = tracedManager(contentDir, localDir);
    await manager.init();

    await manager.resumeThread(threadId, undefined, undefined, {
      msToCreateCall: 7,
      msToCreateFrame: 25,
    });

    const reopen = opens.find((open) => open.openKind === 'resume');
    if (reopen === undefined) throw new Error('the reopen settled one open');
    expect(reopen).toMatchObject({
      threadId,
      status: 'ready',
      sessionMethod: 'session/load',
      clickLead: { msToCreateCall: 7, msToCreateFrame: 25 },
      msFromClick: 25 + reopen.msTotal,
    });
    const hostSteps: readonly OpenStep[] = [
      'loginShellPath',
      'projectSkill',
      'sandboxEnv',
      'harnessMcpProbe',
      'sessionMeta',
    ];
    expect(
      reopen.spans.map((span) => span.step).filter((step) => !hostSteps.includes(step)),
    ).toEqual([
      'savedLog',
      'registry',
      'workspace',
      'launchCheck',
      'agentStart',
      'mcpServers',
      'session',
      'replayQuiescence',
      'sessionSettings',
    ]);
    for (const step of hostSteps) {
      expect
        .soft(spanOf(reopen, step).startMs, step)
        .toBeLessThan(spanOf(reopen, 'agentStart').startMs);
    }
    expect(spanOf(reopen, 'replayQuiescence').startMs).toBeGreaterThanOrEqual(
      endOf(spanOf(reopen, 'session')),
    );
    expect(spanOf(reopen, 'sessionSettings').startMs).toBeGreaterThanOrEqual(
      endOf(spanOf(reopen, 'replayQuiescence')),
    );

    await manager.closeThread(threadId);
  }, 45_000);

  test.skipIf(process.platform === 'win32')(
    'a registry chat asks for its harness MCP entry and its sandbox hosts while the agent starts',
    async () => {
      const binDir = tmp();
      writeRequestingRegistryAgent(binDir, '  finish();\n');
      const opens: SettledOpen[] = [];
      let tick = 0;
      let threadId: string | undefined;
      const asked: { step: string; beforeInitialize: boolean }[] = [];
      const heldTooLong: unknown[] = [];
      const ask = async (step: string): Promise<void> => {
        asked.push({
          step,
          beforeInitialize:
            threadId !== undefined && manager.getInfo(threadId)?.promptCapabilities === null,
        });
        await waitUntil(
          () => threadId !== undefined && internals(manager).child(threadId) != null,
          OPEN_WAIT_MS,
          `the agent process to start while the ${step} is held`,
        ).catch((err: unknown) => {
          heldTooLong.push(err);
        });
      };
      const manager = registryManagerFor('claude-acp', tmp(), tmp(), binDir, {
        openClock: () => {
          tick += 1;
          return tick;
        },
        onOpenSettled: (open) => opens.push(open),
        probeHarnessManagedMcpEntry: async () => {
          await ask('harness MCP probe');
          return null;
        },
        agentCli: {
          binDir: tmp(),
          pin: { OK_BRAIN_ID: 'project-1' },
          sandboxAccess: {
            wholeHosts: ['app.example.com'],
            scopedHosts: async () => {
              await ask('sandbox hosts');
              return ['app.example.com'];
            },
            threadEnv: async () => ({}),
          },
        },
      });
      await manager.init();

      const info = await manager.createThread({ agent: { source: 'registry', id: 'claude-acp' } });
      threadId = info.threadId;
      await waitUntil(
        () => opens.length === 1,
        2 * OPEN_WAIT_MS,
        'the settled open of the registry chat',
      );

      expect(heldTooLong).toEqual([]);
      expect(asked.toSorted((a, b) => a.step.localeCompare(b.step))).toEqual([
        { step: 'harness MCP probe', beforeInitialize: true },
        { step: 'sandbox hosts', beforeInitialize: true },
      ]);
      const [open] = opens;
      if (open === undefined) throw new Error('the registry chat settled one open');
      expect(open.status).toBe('ready');
      const agentStart = spanOf(open, 'agentStart');
      expect(overlap(spanOf(open, 'harnessMcpProbe'), agentStart)).toBe(true);
      expect(overlap(spanOf(open, 'sessionMeta'), agentStart)).toBe(true);

      await manager.closeThread(info.threadId);
    },
    45_000,
  );

  test('the open timeline of a reopen that the agent refuses names the session request and times it', async () => {
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'traced-refused', { FAKE_CAPS: 'load', FAIL_LOAD: '1' });
    const { manager, opens } = tracedManager(tmp(), localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'traced-refused', 'first message');
    await manager.closeThread(threadId);

    await expect(manager.resumeThread(threadId)).rejects.toMatchObject({
      code: 'resume-unsupported',
    });

    const reopen = opens.find((open) => open.openKind === 'resume');
    if (reopen === undefined) throw new Error('the refused reopen settled one open');
    expect(reopen).toMatchObject({ threadId, sessionMethod: 'session/load' });
    expect(reopen.status).not.toBe('ready');
    const steps = reopen.spans.map((span) => span.step);
    expect(steps.slice(-2)).toEqual(['mcpServers', 'session']);
  }, 45_000);

  test('an archived thread rejects a value its options do not offer', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', {
      FAKE_CAPS: 'resume,load',
      FAKE_CONFIG: '1',
    });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'first message');
    await manager.closeThread(threadId);

    expect(() => manager.setConfigOption(threadId, 'model', 'gpt-9')).toThrow();
    expect(() => manager.setConfigOption(threadId, 'nonexistent', 'opus')).toThrow();
    expect(manager.getInfo(threadId)?.configOptions?.[0]?.currentValue).toBe('sonnet');
  }, 45_000);

  test('resume via session/resume: same thread continues, no history duplication', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume,load' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'first message');
    expect(manager.getInfo(threadId)?.availableCommands).toEqual([
      { name: 'fresh_only', description: 'advertised on session/new only' },
    ]);
    await manager.closeThread(threadId);
    expect(manager.getInfo(threadId)?.archived).toBe(true);

    const info = await manager.resumeThread(threadId, 'second message');
    expect(info.archived).toBe(false);
    await waitUntil(
      () =>
        manager.getInfo(threadId)?.status === 'ready' && !internals(manager).turnActive(threadId),
      15_000,
      'resumed turn ended',
    );

    const replayed: Collected = [];
    await manager.subscribe(threadId, 0, collector(replayed));
    expect(replayed.map((e) => e.seq)).toEqual(replayed.map((_, i) => i));
    const userMessages = replayed
      .map((e) => e.event)
      .filter((e): e is Extract<ThreadEvent, { kind: 'user_message' }> => e.kind === 'user_message')
      .map((e) => e.content);
    expect(userMessages).toEqual(['first message', 'second message']);
    expect(agentChunks(replayed)).toEqual([
      notedEcho(localDir, 'first message'),
      'echo:second message',
    ]);
    expect(manager.getInfo(threadId)?.availableCommands).toBeNull();

    await manager.closeThread(threadId);
  }, 45_000);

  test.each([
    ['closed and opened again', false],
    ['opened again after a restart', true],
  ])(
    'a message sent again after its chat was %s is recorded as a resend of the saved message it names, and only when it is that message',
    async (_case, restart) => {
      const contentDir = tmp();
      const localDir = tmp();
      writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume,load' });
      const before = makeManager(contentDir, localDir);
      await before.init();
      const threadId = await runOneTurn(before, 'fake-resume', 'first message');
      await before.closeThread(threadId);
      let manager = before;
      if (restart) {
        await before.destroy();
        manager = makeManager(contentDir, localDir);
        await manager.init();
      }
      await manager.resumeThread(threadId);
      await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 15_000, 'reopened');
      const events: Collected = [];
      await manager.subscribe(threadId, 0, collector(events));
      const userMessages = () => events.filter((e) => e.event.kind === 'user_message');
      const answered = (count: number, what: string) =>
        waitUntil(
          () =>
            userMessages().length === count &&
            manager.getInfo(threadId)?.status === 'ready' &&
            !internals(manager).turnActive(threadId),
          15_000,
          what,
        );
      const original = userMessages()[0]?.seq ?? -1;

      manager.sendPrompt(threadId, 'first message', undefined, undefined, original);
      await answered(2, 'the resend to be answered');
      manager.sendPrompt(threadId, 'other words', undefined, undefined, original);
      await answered(3, 'a message in other words to be answered');

      const [saved, resent, otherWords] = userMessages().map((e) => e.event);
      expect(saved).toMatchObject({ content: 'first message' });
      expect(resent).toMatchObject({ content: 'first message', resendOfSeq: original });
      expect(otherWords).toMatchObject({ content: 'other words' });
      expect(otherWords).not.toHaveProperty('resendOfSeq');

      await manager.closeThread(threadId);
    },
    45_000,
  );

  test('resume resends connection context only when it changed since the last turn', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-context', { FAKE_CAPS: 'resume,load' });
    let context = 'Signed in as account A.';
    const manager = makeManager(contentDir, localDir, { environmentNote: () => context });
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-context', 'first message');
    await manager.closeThread(threadId);

    context = 'Signed in as account B.';
    await manager.resumeThread(threadId, 'second message');
    await waitUntil(
      () =>
        manager.getInfo(threadId)?.status === 'ready' && !internals(manager).turnActive(threadId),
      15_000,
      'resumed turn ended',
    );
    await manager.closeThread(threadId);
    await manager.resumeThread(threadId, 'third message');
    await waitUntil(
      () =>
        manager.getInfo(threadId)?.status === 'ready' && !internals(manager).turnActive(threadId),
      15_000,
      'second resumed turn ended',
    );

    const replayed: Collected = [];
    await manager.subscribe(threadId, 0, collector(replayed));
    const [first, second, third] = agentChunks(replayed);
    expect(first?.endsWith('\n\nSigned in as account A.\n\nfirst message')).toBe(true);
    expect(second?.endsWith('\n\nSigned in as account B.\n\nsecond message')).toBe(true);
    expect(third).toBe('echo:third message');

    await manager.closeThread(threadId);
  }, 60_000);

  test.each<{ code: string; env: Record<string, string>; note: string | undefined }>([
    { code: 'client-outdated', env: {}, note: 'so that route is not usable right now' },
    { code: 'cloud-sign-in-required', env: {}, note: undefined },
    { code: 'api-timeout', env: { FAKE_TOOL_RETRYABLE: 'false' }, note: 'Read the target' },
    {
      code: 'api-timeout',
      env: { FAKE_TOOL_RETRYABLE: 'true' },
      note: 'so that route is not usable right now',
    },
    {
      code: 'api-timeout',
      env: { FAKE_TOOL_RETRYABLE: 'true', FAKE_TOOL_SECOND_RETRYABLE: 'false' },
      note: 'Read the target',
    },
    {
      code: 'api-timeout',
      env: { FAKE_TOOL_RETRYABLE: 'false', FAKE_TOOL_SECOND_RETRYABLE: 'true' },
      note: 'Read the target',
    },
    {
      code: 'identity-unavailable',
      env: { FAKE_TOOL_RETRYABLE: 'true' },
      note: 'so that route is not usable right now',
    },
    {
      code: 'api-not-sent',
      env: { FAKE_TOOL_RETRYABLE: 'false' },
      note: 'so that route is not usable right now',
    },
    {
      code: 'mcp-start-failed',
      env: { FAKE_TOOL_RETRYABLE: 'false' },
      note: 'so that route is not usable right now',
    },
    {
      code: 'cloud-cli-auth-unavailable',
      env: { FAKE_TOOL_RETRYABLE: 'false', FAKE_TOOL_APPLIED_NOTHING: 'true' },
      note: 'so that route is not usable right now',
    },
    {
      code: 'cloud-cli-auth-unavailable',
      env: { FAKE_TOOL_RETRYABLE: 'false' },
      note: 'Read the target',
    },
    {
      code: 'client-outdated',
      env: { FAKE_TOOL_TITLE: 'Bash: npm run build', FAKE_TOOL_NAME: 'Bash' },
      note: undefined,
    },
    {
      code: 'client-outdated',
      env: { FAKE_TOOL_TITLE: 'mcp__open-knowledge-cloud__projects', FAKE_TOOL_NAME: '' },
      note: undefined,
    },
  ])(
    'after a $code tool failure ($env) the next prompt carries the right route note',
    async ({ code, env, note }) => {
      const contentDir = tmp();
      const localDir = tmp();
      writeResumableAgentEntry(localDir, 'fake-route', {
        FAKE_CAPS: 'resume,load',
        FAKE_TOOL_FAILURE_CODE: code,
        ...env,
      });
      const manager = makeManager(contentDir, localDir);
      await manager.init();
      const threadId = await runOneTurn(manager, 'fake-route', 'call-tool');
      for (const prompt of ['second', 'third']) {
        manager.sendPrompt(threadId, prompt);
        await waitUntil(
          () =>
            manager.getInfo(threadId)?.status === 'ready' &&
            !internals(manager).turnActive(threadId),
          15_000,
          `${prompt} turn ended`,
        );
      }
      const events: Collected = [];
      await manager.subscribe(threadId, 0, collector(events));
      const [, second, third] = agentChunks(events);
      expect(second?.includes(`failed with ${code}`)).toBe(note !== undefined);
      if (note !== undefined) expect(second).toContain(note);
      if (note === 'Read the target') expect(second).not.toContain('use the other available');
      expect(second?.endsWith('second')).toBe(true);
      expect(third).toBe('echo:third');
      await manager.closeThread(threadId);
    },
    60_000,
  );

  test('resume via session/load: protocol replay is suppressed, not duplicated', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-load', { FAKE_CAPS: 'load' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-load', 'first message');
    await manager.closeThread(threadId);

    const info = await manager.resumeThread(threadId, 'second message');
    expect(info.archived).toBe(false);
    await waitUntil(
      () =>
        manager.getInfo(threadId)?.status === 'ready' && !internals(manager).turnActive(threadId),
      20_000,
      'resumed turn ended',
    );

    const replayed: Collected = [];
    await manager.subscribe(threadId, 0, collector(replayed));
    expect(agentChunks(replayed)).toEqual([
      notedEcho(localDir, 'first message'),
      'echo:second message',
    ]);
    expect(agentChunks(replayed)).not.toContain('old-user');
    expect(agentChunks(replayed)).not.toContain('old-agent');

    await manager.closeThread(threadId);
  }, 45_000);

  test('resume-unsupported: no capability, and expired sessions, both stay archived and keep the message each one was sent', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-none', { FAKE_CAPS: '' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-none', 'first message');
    await manager.closeThread(threadId);

    await expect(manager.resumeThread(threadId, 'sent with no capability')).rejects.toMatchObject({
      code: 'resume-unsupported',
    });
    expect(manager.getInfo(threadId)?.archived).toBe(true);

    writeResumableAgentEntry(localDir, 'fake-none', { FAKE_CAPS: 'load', FAIL_LOAD: '1' });
    await expect(
      manager.resumeThread(threadId, 'sent to an expired session'),
    ).rejects.toMatchObject({
      code: 'resume-unsupported',
    });
    expect(manager.getInfo(threadId)?.archived).toBe(true);
    const replayed: Collected = [];
    await manager.subscribe(threadId, 0, collector(replayed));
    expect(agentChunks(replayed)).toEqual([notedEcho(localDir, 'first message')]);
    expect(
      replayed.flatMap(({ event }) =>
        event.kind === 'user_message' ? [[event.content, event.beforeReady ?? false]] : [],
      ),
    ).toEqual([
      ['first message', false],
      ['sent with no capability', false],
      ['sent to an expired session', false],
    ]);
  }, 45_000);

  test('an agent that drops its resume capability retires the offer instead of repeating it', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-flip', { FAKE_CAPS: 'resume' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-flip', 'first message');
    await manager.closeThread(threadId);
    expect(manager.getInfo(threadId)?.resumable).toBe(true);

    writeResumableAgentEntry(localDir, 'fake-flip', { FAKE_CAPS: '' });
    await expect(manager.resumeThread(threadId, 'again')).rejects.toMatchObject({
      code: 'resume-unsupported',
    });
    expect(manager.getInfo(threadId)?.archived).toBe(true);
    expect(manager.getInfo(threadId)?.resumable).toBe(false);

    const manager2 = makeManager(contentDir, localDir);
    await manager2.init();
    const rehydrated = manager2.listThreads().find((t) => t.threadId === threadId);
    expect(rehydrated?.resumable).toBe(false);
  }, 45_000);

  test('delete refuses live threads, removes archived ones and their files', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'to be deleted');

    await expect(manager.deleteThread(threadId)).rejects.toMatchObject({ code: 'not-ready' });

    await manager.closeThread(threadId);
    const threadsDir = join(localDir, 'threads');
    expect(existsSync(join(threadsDir, `${threadId}.ndjson`))).toBe(true);
    expect(existsSync(join(threadsDir, `${threadId}.meta.json`))).toBe(true);

    await manager.deleteThread(threadId);
    expect(manager.listThreads()).toHaveLength(0);
    expect(existsSync(join(threadsDir, `${threadId}.ndjson`))).toBe(false);
    expect(existsSync(join(threadsDir, `${threadId}.meta.json`))).toBe(false);
  }, 45_000);

  test('the thread-change listener hears each info change and each delete', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume' });
    let changes = 0;
    const manager = makeManager(contentDir, localDir, { onThreadsChanged: () => changes++ });
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'to be renamed and deleted');
    await manager.closeThread(threadId);
    const beforeRename = changes;
    expect(beforeRename).toBeGreaterThan(0);
    await manager.renameThread(threadId, 'Renamed');
    expect(changes).toBeGreaterThan(beforeRename);
    const beforeDelete = changes;
    await manager.deleteThread(threadId);
    expect(changes).toBeGreaterThan(beforeDelete);
  }, 45_000);

  test('a thread-change listener that throws is logged and the change still lands', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume' });
    const warned = vi.spyOn(log, 'warn');
    const manager = makeManager(contentDir, localDir, {
      onThreadsChanged: () => {
        throw new Error('listener failed');
      },
    });
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'throwing listener');
    await manager.closeThread(threadId);
    await manager.renameThread(threadId, 'Renamed anyway');
    expect(manager.getInfo(threadId)?.title).toBe('Renamed anyway');
    await manager.deleteThread(threadId);
    expect(manager.listThreads()).toHaveLength(0);
    expect(warned).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'listener failed' }) },
      '[acp-threads] a thread-change listener failed',
    );
  }, 45_000);

  test('a rename that lands while its chat is being deleted does not bring the chat back', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'to be deleted');
    await manager.closeThread(threadId);
    await manager.destroy();

    const next = makeManager(contentDir, localDir);
    await next.init();
    await next.subscribe(threadId, 0, () => {});
    const renaming = next.renameThread(threadId, 'Renamed while deleting');
    await next.deleteThread(threadId);
    await renaming;
    await internals(next).persisted(threadId);

    const threadsDir = join(localDir, 'threads');
    expect(existsSync(join(threadsDir, `${threadId}.ndjson`))).toBe(false);
    expect(existsSync(join(threadsDir, `${threadId}.meta.json`))).toBe(false);
    const after = makeManager(contentDir, localDir);
    await after.init();
    expect(after.listThreads()).toEqual([]);
  }, 45_000);

  async function archivedChatOf(localDir: string, contentDir: string): Promise<string> {
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'keep me');
    await manager.closeThread(threadId);
    await manager.destroy();
    return threadId;
  }

  test.for(['meta.json', 'ndjson'] as const)(
    'a chat whose .%s file cannot be removed is not deleted: it stays listed whole and can be deleted later',
    { timeout: 45_000 },
    async (stuck) => {
      const contentDir = tmp();
      const localDir = tmp();
      writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume' });
      const threadId = await archivedChatOf(localDir, contentDir);
      const manager = makeManager(contentDir, localDir);
      await manager.init();
      const fileOf = (kind: 'meta.json' | 'ndjson') =>
        join(localDir, 'threads', `${threadId}.${kind}`);
      const saved = readFileSync(fileOf(stuck), 'utf8');
      rmSync(fileOf(stuck));
      mkdirSync(fileOf(stuck));
      writeFileSync(join(fileOf(stuck), 'blocker'), '');

      await expect(manager.deleteThread(threadId)).rejects.toMatchObject({ code: 'not-ready' });
      expect(manager.listThreads().map((info) => info.threadId)).toEqual([threadId]);
      await internals(manager).persisted(threadId);
      expect(existsSync(fileOf('meta.json')) && existsSync(fileOf('ndjson'))).toBe(true);

      rmSync(fileOf(stuck), { recursive: true });
      writeFileSync(fileOf(stuck), saved);
      const events: Collected = [];
      await manager.subscribe(threadId, 0, collector(events));
      expect(agentChunks(events).join('')).toContain('keep me');
      expect((await manager.resumeThread(threadId)).status).toBe('ready');
      manager.sendPrompt(threadId, 'and one more');
      await waitUntil(
        () => agentChunks(events).join('').includes('and one more'),
        10_000,
        'the next answer',
      );
      await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 10_000, 'the turn end');
      await manager.closeThread(threadId);
      const history = readFileSync(fileOf('ndjson'), 'utf8');
      expect(history).toContain('keep me');
      expect(history).toContain('and one more');
      await manager.deleteThread(threadId);
      expect(manager.listThreads()).toEqual([]);
      expect(existsSync(fileOf('meta.json')) || existsSync(fileOf('ndjson'))).toBe(false);
    },
  );

  test('a window that closes during a delete that fails is not brought back as a viewer', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume' });
    const threadId = await archivedChatOf(localDir, contentDir);
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const eventsPath = join(localDir, 'threads', `${threadId}.ndjson`);
    const stays: Collected = [];
    const leaves: Collected = [];
    const leaving = collector(leaves);
    await manager.subscribe(threadId, 0, collector(stays));
    await manager.subscribe(threadId, 0, leaving);
    const saved = readFileSync(eventsPath, 'utf8');
    rmSync(eventsPath);
    mkdirSync(eventsPath);
    writeFileSync(join(eventsPath, 'blocker'), '');

    const deleting = manager.deleteThread(threadId);
    manager.unsubscribe(threadId, leaving);
    await expect(deleting).rejects.toMatchObject({ code: 'not-ready' });
    rmSync(eventsPath, { recursive: true });
    writeFileSync(eventsPath, saved);
    const [stayed, left] = [stays.length, leaves.length];
    await manager.resumeThread(threadId);
    await waitUntil(() => stays.length > stayed, 10_000, 'the window that stayed to be told');
    expect(leaves).toHaveLength(left);
  }, 45_000);

  test('a saved log that stops taking writes is named on the chat, keeps its transcript whole and reads as incomplete after a restart', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'first message');
    const infos: ThreadInfo[] = [];
    await manager.subscribe(threadId, 0, (frame) => {
      if (frame.op === 'info') infos.push(frame.info);
    });
    const eventsPath = join(localDir, 'threads', `${threadId}.ndjson`);
    await waitUntil(
      () =>
        existsSync(eventsPath) && readFileSync(eventsPath, 'utf8').includes('"kind":"turn_ended"'),
      15_000,
      'the first turn to reach the saved log',
    );
    await internals(manager).persisted(threadId);
    renameSync(eventsPath, `${eventsPath}.kept`);
    mkdirSync(eventsPath);

    manager.sendPrompt(threadId, 'second message');
    await waitUntil(
      () => infos.some((info) => info.savedLog !== undefined),
      15_000,
      'the broken saved log to reach subscribers',
    );
    await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 15_000, 'turn ended');
    const notSaving = { state: 'not-saving', reason: 'write-failed', since: expect.any(Number) };
    expect(infos.find((info) => info.savedLog !== undefined)?.savedLog).toEqual(notSaving);
    expect(manager.getInfo(threadId)?.savedLog).toEqual(notSaving);

    await manager.closeThread(threadId);
    const replayed: Collected = [];
    await manager.subscribe(threadId, 0, collector(replayed));
    expect(replayed.map((e) => e.seq)).toEqual(replayed.map((_, i) => i));
    expect(replayed.at(-1)?.seq).toBe(manager.getInfo(threadId)?.lastSeq);
    expect(agentChunks(replayed).join('')).toContain('second message');
    await manager.destroy();

    const persisted = JSON.parse(
      readFileSync(join(localDir, 'threads', `${threadId}.meta.json`), 'utf8'),
    ) as { info: Record<string, unknown>; savedLogFailure?: unknown };
    expect(persisted.savedLogFailure).toEqual({
      reason: 'write-failed',
      since: expect.any(Number),
    });
    expect(persisted.info.savedLog).toBeUndefined();
    rmSync(eventsPath, { recursive: true });
    renameSync(`${eventsPath}.kept`, eventsPath);
    const next = makeManager(contentDir, localDir);
    await next.init();
    expect(next.getInfo(threadId)?.savedLog).toEqual({
      state: 'incomplete',
      reason: 'write-failed',
      since: expect.any(Number),
    });
    const afterRestart: Collected = [];
    await next.subscribe(threadId, 0, collector(afterRestart));
    expect(afterRestart.at(-1)?.seq).toBe(next.getInfo(threadId)?.lastSeq);
    expect(agentChunks(afterRestart).join('')).toContain('first message');
  }, 45_000);

  test('a planted chat id never loads, and deleting a chat leaves files outside the store alone', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const outside = tmp();
    writeFileSync(join(outside, 'keep.txt'), 'x');
    const threadsDir = join(localDir, 'threads');
    mkdirSync(threadsDir, { recursive: true });
    const traversal = relative(threadsDir, outside);
    for (const [i, threadId] of [traversal, ''].entries()) {
      writeFileSync(
        join(threadsDir, `planted-${i}.meta.json`),
        JSON.stringify({
          version: 1,
          info: {
            threadId,
            agent: { id: 'fake-resume', name: 'Fake', source: 'custom' },
            title: 'Planted',
            status: 'exited',
            createdAt: 1,
            lastActivityAt: 2,
            modes: null,
            configOptions: null,
            lastSeq: -1,
            archived: true,
          },
          sessionId: null,
          cwd: contentDir,
          agentRef: { source: 'custom', id: 'fake-resume' },
        }),
      );
    }
    writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    expect(manager.listThreads()).toHaveLength(0);
    for (const threadId of [traversal, '']) {
      await expect(manager.deleteThread(threadId)).rejects.toThrow();
    }

    const threadId = await runOneTurn(manager, 'fake-resume', 'browse');
    await manager.closeThread(threadId);

    await manager.deleteThread(threadId);
    expect(manager.listThreads()).toHaveLength(0);
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
  }, 45_000);

  test('destroy waits for an earlier close to finish archiving the chat', async ({ signal }) => {
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume' });
    const entered = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => release.resolve(), { once: true });
    const manager = makeManager(tmp(), localDir, {
      onSessionEnd: async (id) => {
        entered.resolve(id);
        await release.promise;
      },
    });
    const completed: string[] = [];
    const operations: Promise<number>[] = [];
    try {
      await manager.init();
      const threadId = await runOneTurn(manager, 'fake-resume', 'close before shutdown');
      operations.push(manager.closeThread(threadId).then(() => completed.push('close')));
      expect(await entered.promise).toBe(threadId);
      operations.push(manager.destroy().then(() => completed.push('shutdown')));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(completed).toEqual([]);
    } finally {
      release.resolve();
      await Promise.all(operations);
    }
    expect(completed).toEqual(['close', 'shutdown']);
  });

  test('destroy() archives running threads; a new manager can resume them', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'fake-resume', { FAKE_CAPS: 'resume' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const threadId = await runOneTurn(manager, 'fake-resume', 'survives shutdown');
    await manager.destroy();

    const manager2 = makeManager(contentDir, localDir);
    await manager2.init();
    const rehydrated = manager2.listThreads().find((t) => t.threadId === threadId);
    expect(rehydrated?.archived).toBe(true);

    const info = await manager2.resumeThread(threadId, 'and continues');
    expect(info.archived).toBe(false);
    await waitUntil(
      () => manager2.getInfo(threadId)?.status === 'ready',
      15_000,
      'resumed after restart',
    );
    const replayed: Collected = [];
    await manager2.subscribe(threadId, 0, collector(replayed));
    expect(agentChunks(replayed)).toContain(notedEcho(localDir, 'survives shutdown'));
    await manager2.closeThread(threadId);
  }, 45_000);
});

function fsWriteThrough(
  manager: AcpThreadManager,
): (record: unknown, path: string, content: string) => Promise<unknown> {
  const internal = manager as unknown as {
    opts: unknown;
    handleFsWrite: (
      options: unknown,
      record: unknown,
      path: string,
      content: string,
    ) => Promise<unknown>;
  };
  return (record, path, content) =>
    internal.handleFsWrite(
      internal.opts,
      { askedDrafts: [], ...(record as object) },
      path,
      content,
    );
}

describe('handleFsWrite exclusion gate', () => {
  test('writes into ignored namespaces are rejected; a file that is not a document is written as is', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const ignored = (rel: string) => rel.startsWith('.openknowledge/') || rel.startsWith('.git/');
    const manager = makeManager(contentDir, localDir, {
      isIgnoredPath: ignored,
      isExcludedPath: ignored,
    });
    const m = { handleFsWrite: fsWriteThrough(manager) };
    const record = { turn: { kind: 'idle' }, info: { lastActivityAt: 0 } };

    await expect(
      m.handleFsWrite(record, join(contentDir, '.openknowledge', 'local', 'acp-agents.json'), '[]'),
    ).rejects.toThrow(/excluded from the brain content scope/);
    await expect(
      m.handleFsWrite(record, join(contentDir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh'),
    ).rejects.toThrow(/excluded from the brain content scope/);

    const answer = await m.handleFsWrite(record, join(contentDir, 'assets', 'logo.png'), 'png');
    expect(answer).toEqual({});
    expect(readFileSync(join(contentDir, 'assets', 'logo.png'), 'utf8')).toBe('png');
  });
});

describe('confineToContentDir', () => {
  test('names a document for Markdown, Mermaid, Excalidraw and text files, and none for other files', async () => {
    const contentDir = tmp();
    const documentPathOf = async (rel: string) =>
      (await confineToContentDir(contentDir, join(contentDir, rel), () => false)).documentPath;

    expect(await documentPathOf('notes/a.md')).toBe('notes/a.md');
    expect(await documentPathOf('notes/b.mdx')).toBe('notes/b.mdx');
    expect(await documentPathOf('diagrams/flow.mmd')).toBe('diagrams/flow.mmd');
    expect(await documentPathOf('boards/plan.excalidraw')).toBe('boards/plan.excalidraw');
    expect(await documentPathOf('notes/todo.txt')).toBe('notes/todo.txt');
    expect(await documentPathOf('assets/logo.png')).toBeNull();
  });

  test('names no document for a path the content filter excludes', async () => {
    const contentDir = tmp();
    const confined = await confineToContentDir(
      contentDir,
      join(contentDir, '.github', 'notes.md'),
      (rel) => rel.startsWith('.github/'),
    );
    expect(confined.documentPath).toBeNull();
  });
});

describe('handleFsWrite through the agent write route', () => {
  interface RouteCall {
    method: string;
    path: string;
    body: Record<string, unknown>;
  }

  function routeAnswering(
    status: number,
    body: Record<string, unknown>,
    calls: RouteCall[] = [],
  ): LocalApiDispatch {
    return async (method, path, options) => {
      calls.push({ method, path, body: JSON.parse(String(options?.body)) });
      return { status, bodyText: JSON.stringify(body) };
    };
  }

  function fsWriteOf(
    manager: AcpThreadManager,
  ): (record: unknown, path: string, content: string) => Promise<unknown> {
    return fsWriteThrough(manager);
  }

  const record = {
    agentSessionId: 'acp-thread-1',
    turn: { kind: 'idle' },
    info: { lastActivityAt: 0, agent: { id: 'codex-acp', name: 'Codex' } },
  };

  async function refusal(
    pending: Promise<unknown>,
  ): Promise<{ code?: number; message?: string; data?: unknown }> {
    return pending.then(
      () => ({}),
      (reason: unknown) => reason as { code?: number; message?: string; data?: unknown },
    );
  }

  test('a saved write returns its outcome under _meta, sent as a whole-document replace', async () => {
    const contentDir = tmp();
    const calls: RouteCall[] = [];
    const localApi = routeAnswering(
      200,
      { outcome: 'merged-first', saved: true, nextStep: 're-read' },
      calls,
    );
    const manager = makeManager(contentDir, tmp(), { localApi });

    const result = await fsWriteOf(manager)(
      record,
      join(contentDir, 'notes', 'shared.mdx'),
      '# Shared\n',
    );

    expect(result).toEqual({
      _meta: { openknowledge: { outcome: 'merged-first', saved: true, nextStep: 're-read' } },
    });
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/internal/acp/document-write',
        body: {
          documentPath: 'notes/shared.mdx',
          file: 'notes/shared.mdx',
          markdown: '# Shared\n',
          extension: '.mdx',
          agentId: 'acp-thread-1',
          agentName: 'Codex',
          clientName: 'codex-acp',
        },
      },
    ]);
  });

  test('a concurrent replace keeps code -32009 and its data, with the outcome added', async () => {
    const contentDir = tmp();
    const localApi = routeAnswering(409, {
      type: 'urn:openknowledge:error:concurrent-overwrite-refused',
      title: 'Concurrent overwrite refused.',
      file: 'notes/shared.md',
      retryAfterSeconds: 3,
      outcome: 'refused',
      saved: false,
      nextStep: 'retry',
    });
    const manager = makeManager(contentDir, tmp(), { localApi });

    const error = await refusal(
      fsWriteOf(manager)(record, join(contentDir, 'notes', 'shared.md'), '# From B\n'),
    );

    expect(error.code).toBe(-32009);
    expect(error.message).toBe(
      'Another writer changed this document recently. Wait a few seconds and retry.',
    );
    expect(error.data).toEqual({
      type: 'urn:openknowledge:error:concurrent-overwrite-refused',
      file: 'notes/shared.md',
      retryable: true,
      retryAfterSeconds: 3,
      outcome: 'refused',
      saved: false,
      nextStep: 'retry',
    });
  });

  test.each([
    [409, 'urn:openknowledge:error:both-kept', 'both-kept', true, 're-read'],
    [503, 'urn:openknowledge:error:save-held', 'projection-held', false, 're-read'],
    [409, 'urn:openknowledge:error:document-in-conflict', 'refused', false, 'none'],
  ] as const)(
    'a %i %s returns code -32010 naming the outcome',
    async (status, type, outcome, saved, nextStep) => {
      const contentDir = tmp();
      const localApi = routeAnswering(status, {
        type,
        title: 'Edit title.',
        detail: 'What happened and what to do.',
        outcome,
        saved,
        nextStep,
      });
      const manager = makeManager(contentDir, tmp(), { localApi });

      const error = await refusal(
        fsWriteOf(manager)(record, join(contentDir, 'notes', 'shared.md'), '# Shared\n'),
      );

      expect(error.code).toBe(-32010);
      expect(error.message).toBe('Edit title. What happened and what to do.');
      expect(error.data).toEqual({ type, file: 'notes/shared.md', outcome, saved, nextStep });
    },
  );

  test('a document write with neither a route nor a session manager fails instead of answering success', async () => {
    const contentDir = tmp();
    const manager = makeManager(contentDir, tmp(), { sessionManager: undefined });

    await expect(
      fsWriteOf(manager)(record, join(contentDir, 'notes', 'shared.md'), '# Shared\n'),
    ).rejects.toThrow(/does not accept host file writes/);
  });
});

describe('handleFsWrite through the session manager when no route is wired', () => {
  function createSessionManager(): AgentSessionManager {
    const hocuspocus = new Hocuspocus({ quiet: true });
    const sessionManager = new AgentSessionManager(hocuspocus, { minEvictableIdleMs: 0 });
    onTestFinished(async () => {
      await sessionManager.closeAll();
    });
    return sessionManager;
  }

  test('holds the session through the write and releases it afterwards', async () => {
    const contentDir = tmp();
    const sessionManager = createSessionManager();
    const session = await sessionManager.getSession('notes/shared.md', 'agent-a');
    const evictionAttempts: Promise<boolean>[] = [];
    const activity = session.dc.document.getMap('agent-flash');
    session.dc.document.transact(() => {
      activity.set('earlier-writer', { agentId: 'earlier-writer', type: 'replace', timestamp: 1 });
    }, session.origin);
    activity.observe(() => {
      evictionAttempts.push(
        sessionManager.unloadIdleDocumentsUntil(
          () => !sessionManager.hasSession('notes/shared.md', 'agent-a'),
        ),
      );
    });
    const manager = makeManager(contentDir, tmp(), { sessionManager });

    await expect(
      fsWriteThrough(manager)(
        {
          agentSessionId: 'agent-a',
          turn: { kind: 'idle' },
          info: { lastActivityAt: 0, agent: { id: 'codex', name: 'Agent A' } },
        },
        join(contentDir, 'notes', 'shared.md'),
        '# From A\n',
      ),
    ).resolves.toEqual({});

    expect([...activity.keys()]).toEqual(['agent-a']);
    expect(await Promise.all(evictionAttempts)).toEqual([false]);
    expect(sessionManager.hasSession('notes/shared.md', 'agent-a')).toBe(true);
    expect(session.dc.document.getText('source').toString()).toBe('# From A\n');
    expect(session.um.canUndo()).toBe(true);
    await expect(
      sessionManager.unloadIdleDocumentsUntil(
        () => !sessionManager.hasSession('notes/shared.md', 'agent-a'),
      ),
    ).resolves.toBe(true);
  });

  test('a concurrent replace returns one small ACP error with its outcome and keeps the peer content', async () => {
    const contentDir = tmp();
    const sessionManager = createSessionManager();
    const manager = makeManager(contentDir, tmp(), { sessionManager });
    const fsWrite = fsWriteThrough(manager);
    const path = join(contentDir, 'notes', 'shared.md');
    const record = (agentSessionId: string) => ({
      agentSessionId,
      turn: { kind: 'idle' },
      info: { lastActivityAt: 0, agent: { id: 'codex', name: agentSessionId } },
    });

    expect(await fsWrite(record('agent-a'), path, '# From A\n')).toEqual({});
    const document = (await sessionManager.getSession('notes/shared.md', 'agent-a')).dc.document;
    const before = document.getText('source').toString();
    expect(before).toBe('# From A\n');
    const error = await fsWrite(record('agent-b'), path, '# From B\n').then(
      () => undefined,
      (reason: unknown) => reason as { code?: number; message?: string; data?: unknown },
    );

    expect(error?.code).toBe(-32009);
    expect(error?.message).toBe(
      'Another writer changed this document recently. Wait a few seconds and retry.',
    );
    expect(error?.data).toEqual({
      type: 'urn:openknowledge:error:concurrent-overwrite-refused',
      file: 'notes/shared.md',
      retryable: true,
      retryAfterSeconds: 3,
      outcome: 'refused',
      saved: false,
      nextStep: 'retry',
    });
    expect(document.getText('source').toString()).toBe(before);
    await expect(
      sessionManager.unloadIdleDocumentsUntil(
        () =>
          !sessionManager.hasSession('notes/shared.md', 'agent-a') &&
          !sessionManager.hasSession('notes/shared.md', 'agent-b'),
      ),
    ).resolves.toBe(true);
  });

  test('a Mermaid file is written to disk as is', async () => {
    const contentDir = tmp();
    const manager = makeManager(contentDir, tmp());
    const fsWrite = fsWriteThrough(manager);

    const answer = await fsWrite(
      { turn: { kind: 'idle' }, info: { lastActivityAt: 0 } },
      join(contentDir, 'diagrams', 'flow.mmd'),
      'graph TD\n',
    );

    expect(answer).toEqual({});
    expect(readFileSync(join(contentDir, 'diagrams', 'flow.mmd'), 'utf8')).toBe('graph TD\n');
  });
});

function writeRequestingRegistryAgent(
  binDir: string,
  promptBody: string,
  options: { loadable?: boolean; resumable?: boolean } = {},
): void {
  const agentPath = join(binDir, 'agent.mjs');
  writeRequestingAgentScript(agentPath, promptBody, options);
  writeRegistryAgentCommands(binDir, agentPath);
}

function writeRegistryAgentCommands(binDir: string, agentPath: string): void {
  writeFileSync(join(binDir, 'npx'), `#!/bin/sh\nexec "${process.execPath}" "${agentPath}"\n`, {
    mode: 0o755,
  });
  writeFileSync(
    join(binDir, 'node'),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v${process.versions.node}; exit 0; fi\nexec "${process.execPath}" "$@"\n`,
    { mode: 0o755 },
  );
}

describe('AcpThreadManager terminals + permission effects', () => {
  type Collected = Array<{ seq: number; event: ThreadEvent }>;
  const collect = (into: Collected) => (frame: ThreadServerFrame) => {
    if (frame.op === 'event') into.push({ seq: frame.seq, event: frame.event });
    if (frame.op === 'events') {
      for (const [i, event] of frame.events.entries()) {
        into.push({ seq: frame.fromSeq + i, event });
      }
    }
  };
  const agentText = (events: Collected): string =>
    events
      .map((e) => e.event)
      .filter((e) => e.kind === 'session_update')
      .map((e) => {
        const update = (e as { update?: { sessionUpdate?: string; content?: { text?: string } } })
          .update;
        return update?.sessionUpdate === 'agent_message_chunk' ? (update.content?.text ?? '') : '';
      })
      .join('');

  test('only a manager asked to export the thread id gives it to the agent', async () => {
    const seen: string[] = [];
    for (const threadIdEnv of [false, true]) {
      const localDir = tmp();
      writeRequestingAgentEntry(
        localDir,
        'thread-env-agent',
        `
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'thread:' + (process.env.OPENKNOWLEDGE_THREAD_ID ?? 'none') + ';' },
  });
  finish();
`,
      );
      const manager = makeManager(tmp(), localDir, { threadIdEnv });
      const info = await manager.createThread({
        agent: { source: 'custom', id: 'thread-env-agent' },
      });
      const events: Collected = [];
      await manager.subscribe(info.threadId, 0, collect(events));
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
      manager.sendPrompt(info.threadId, 'which thread');
      await waitUntil(() => agentText(events).includes('thread:'), 20_000, 'thread reply');
      seen.push(agentText(events).replace(info.threadId, 'ID'));
      await manager.closeThread(info.threadId);
    }
    expect(seen).toEqual(['thread:none;', 'thread:ID;']);
  }, 60_000);

  test('an agent on a host that gives it no CLI still carries its chat as its connection', async () => {
    const localDir = tmp();
    writeRequestingAgentEntry(
      localDir,
      'connection-env-agent',
      `
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'connection:' + (process.env.OK_CONNECTION_ID ?? 'none') + ';' },
  });
  finish();
`,
    );
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'connection-env-agent' },
    });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'which connection');
    await waitUntil(() => agentText(events).includes('connection:'), 20_000, 'connection reply');
    expect(agentText(events)).toContain(`connection:${info.threadId};`);
    await manager.closeThread(info.threadId);
  }, 60_000);

  test.each([
    [
      'reports its end',
      "notify({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' }); finish();",
      false,
      false,
    ],
    ['dies before it reports its end', null, false, false],
    ['dies after printing outside a failed turn', null, true, false],
    ['is stopped for a retry after a failed turn', null, true, true],
  ] as const)(
    'a command that prints a megabyte in small pieces and then %s is saved up to the limit of a terminal, with its end',
    async (_how, ending, afterFailure, retry) => {
      const localDir = tmp();
      writeRequestingAgentEntry(
        localDir,
        'printing-agent',
        `
  const { existsSync } = await import('node:fs');
  const waitForFile = async (name) => {
    while (!existsSync(${JSON.stringify(localDir)} + '/' + name)) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  if (${afterFailure}) {
    write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'prompt failed' } });
    await waitForFile('print');
  }
  notify({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'pnpm build', kind: 'execute', status: 'in_progress' });
  for (let at = 0; at < 256; at += 1)
    notify({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c1',
      _meta: { terminal_output_delta: { data: ('line ' + at + ' ').padEnd(4096, '.'), terminal_id: 'c1' } },
    });
  ${
    ending ??
    `
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'printed' } });
    await waitForFile('exit');
    process.exit(1);
  `
  }
`,
      );
      const manager = makeManager(tmp(), localDir);
      await manager.init();
      const { threadId } = await manager.createThread({
        agent: { source: 'custom', id: 'printing-agent' },
      });
      const events: Collected = [];
      await manager.subscribe(threadId, 0, collect(events));
      await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 15_000, 'ready');
      manager.sendPrompt(threadId, 'build it');
      if (afterFailure) {
        await waitUntil(
          () => manager.getInfo(threadId)?.status === 'error',
          15_000,
          'failed prompt',
        );
        writeFileSync(join(localDir, 'print'), 'go');
      }
      if (ending === null) {
        await waitUntil(() => agentText(events).includes('printed'), 15_000, 'last output');
        if (retry) {
          writeRequestingAgentEntry(
            localDir,
            'printing-agent',
            "notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'retried' } }); finish();",
          );
          await manager.retryThread(threadId);
          manager.sendPrompt(threadId, 'try again');
          await waitUntil(() => agentText(events).includes('retried'), 15_000, 'the retry');
        } else writeFileSync(join(localDir, 'exit'), 'go');
      }
      await waitUntil(
        () => events.some(({ event }) => event.kind === 'turn_ended'),
        20_000,
        'the end of the turn',
      );
      if (afterFailure)
        await waitUntil(
          () =>
            events.some(
              ({ event }) =>
                event.kind === 'session_update' &&
                JSON.stringify(event.update).includes('line 255 .'),
            ),
          10_000,
          'the held end on agent exit',
        );
      await manager.closeThread(threadId);

      const saved = readFileSync(join(localDir, 'threads', `${threadId}.ndjson`), 'utf8');
      expect(saved).toContain('line 0 .');
      expect(saved).toContain('line 255 .');
      expect(saved).toContain('output truncated');
      if (retry) expect(saved.indexOf('line 255 .')).toBeLessThan(saved.indexOf('retried'));
      expect(saved.length).toBeLessThan(400 * 1024);
    },
    60_000,
  );

  const NO_REPORT_WARNING =
    '[acp-threads] no tool call report arrived for a permission request; deciding it without the reported tool';

  async function startMcpApprovalChat(
    agentId: string,
    promptBody: string,
    extra?: Parameters<typeof makeManager>[2],
  ) {
    const localDir = tmp();
    writeRequestingAgentEntry(localDir, agentId, promptBody);
    const manager = makeManager(tmp(), localDir, extra);
    const info = await manager.createThread({ agent: { source: 'custom', id: agentId } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    const requests = () =>
      events
        .map((e) => e.event)
        .filter(
          (e): e is Extract<ThreadEvent, { kind: 'permission_request' }> =>
            e.kind === 'permission_request',
        );
    return { manager, threadId: info.threadId, events, requests };
  }

  const elicitAgent = (requestedSchema: unknown) => `
  if (!clientCaps.elicitation || !clientCaps.elicitation.form) {
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer:no-form-capability;' } });
    return finish();
  }
  const answer = await request('elicitation/create', {
    mode: 'form',
    message: 'Upgrade plan for team-wiki',
    requestedSchema: ${JSON.stringify(requestedSchema)},
  }).catch((err) => ({ error: err.message }));
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer:' + JSON.stringify(answer) + ';' } });
  finish();
`;
  const ELICIT_AGENT = elicitAgent({
    type: 'object',
    properties: {
      destination: {
        type: 'string',
        oneOf: [
          { const: 'team', title: 'Example Team' },
          { const: 'local', title: 'Local' },
        ],
      },
      approve: { type: 'boolean', title: 'Approve this plan' },
    },
    required: ['destination', 'approve'],
  });

  test.each([
    [
      'accepted answers',
      { action: 'accept', content: { destination: 'local', approve: true } },
      { action: 'accept', content: { destination: 'local', approve: true } },
    ],
    [
      'answers that skip a required field',
      { action: 'accept', content: { destination: 'local' } },
      { action: 'cancel' },
    ],
    ['a decline', { action: 'decline' }, { action: 'decline' }],
  ] as const)(
    'a form question passes %s back to the agent',
    async (_name, outcome, sent) => {
      const chat = await startMcpApprovalChat('elicit-agent', ELICIT_AGENT);
      chat.manager.sendPrompt(chat.threadId, 'plan the upgrade');
      const asked = () =>
        chat.events
          .map((e) => e.event)
          .find(
            (e): e is Extract<ThreadEvent, { kind: 'elicitation_request' }> =>
              e.kind === 'elicitation_request',
          );
      await waitUntil(() => asked() !== undefined, 20_000, 'the form question');
      const question = asked();
      if (question === undefined) throw new Error('unreachable');
      expect(question.fields.map((f) => [f.key, f.kind])).toEqual([
        ['destination', 'choice'],
        ['approve', 'boolean'],
      ]);
      expect(chat.manager.getInfo(chat.threadId)?.status).toBe('awaiting_permission');
      chat.manager.respondElicitation(chat.threadId, question.requestId, outcome);
      await waitUntil(() => agentText(chat.events).includes('answer:'), 20_000, 'answer');
      expect(agentText(chat.events)).toContain(`answer:${JSON.stringify(sent)};`);
      await chat.manager.closeThread(chat.threadId);
    },
    60_000,
  );

  test('a form the chat cannot show reaches the agent as invalid params, not a refusal', async () => {
    const chat = await startMcpApprovalChat(
      'elicit-agent',
      elicitAgent({ type: 'object', properties: { nested: { type: 'object' } } }),
    );
    chat.manager.sendPrompt(chat.threadId, 'plan the upgrade');
    await waitUntil(() => agentText(chat.events).includes('answer:'), 20_000, 'answer');
    expect(agentText(chat.events)).toMatch(/answer:\{"error":"Invalid params[^;]*"\};/);
    expect(chat.events.some((e) => e.event.kind === 'elicitation_request')).toBe(false);
    await chat.manager.closeThread(chat.threadId);
  }, 60_000);

  test('an unanswered form question times out as a cancel for the agent', async () => {
    const chat = await startMcpApprovalChat('elicit-agent', ELICIT_AGENT, {
      permissionTimeoutMs: 200,
    });
    chat.manager.sendPrompt(chat.threadId, 'plan the upgrade');
    await waitUntil(() => agentText(chat.events).includes('answer:'), 20_000, 'answer');
    expect(agentText(chat.events)).toContain('answer:{"action":"cancel"};');
    expect(chat.events.map((e) => e.event)).toContainEqual(
      expect.objectContaining({
        kind: 'elicitation_resolved',
        action: 'cancel',
        reason: 'timeout',
      }),
    );
    await chat.manager.closeThread(chat.threadId);
  }, 60_000);

  test('a form question still open when the chat closes is cancelled for the agent', async () => {
    const chat = await startMcpApprovalChat('elicit-agent', ELICIT_AGENT);
    chat.manager.sendPrompt(chat.threadId, 'plan the upgrade');
    await waitUntil(
      () => chat.events.some((e) => e.event.kind === 'elicitation_request'),
      20_000,
      'the form question',
    );
    await chat.manager.closeThread(chat.threadId);
    expect(chat.events.map((e) => e.event)).toContainEqual(
      expect.objectContaining({ kind: 'elicitation_resolved', action: 'cancel', auto: true }),
    );
  }, 60_000);

  const MCP_APPROVAL_OPTIONS = `[
    { optionId: 'approved', name: 'Allow', kind: 'allow_once' },
    { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
  ]`;

  test('a Codex MCP approval waits for the tool call reported after it and is judged as that tool', async () => {
    const warn = vi.spyOn(log, 'warn');
    const chat = await startMcpApprovalChat(
      'codex-acp',
      `
  const pending = request('session/request_permission', {
    toolCall: { toolCallId: 'call-delete', kind: 'read', status: 'pending' },
    _meta: { is_mcp_tool_approval: true },
    options: ${MCP_APPROVAL_OPTIONS},
  });
  setTimeout(() => notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-delete',
    title: 'mcp.open-knowledge.delete',
    kind: 'read',
    status: 'pending',
    rawInput: { server: 'open-knowledge', tool: 'delete', arguments: { path: 'notes/a.md' } },
    _meta: { is_mcp_tool_call: true },
  }), 150);
  const outcome = (await pending).outcome;
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer:' + (outcome.outcome === 'selected' ? outcome.optionId : outcome.outcome) + ';' } });
  finish();
`,
    );
    chat.manager.sendPrompt(chat.threadId, 'delete the note');

    await waitUntil(() => chat.requests().length === 1, 20_000, 'the delete prompt');
    const prompt = chat.requests()[0];
    if (prompt === undefined) throw new Error('unreachable');
    expect(prompt.toolCall.title).toBe('mcp.open-knowledge.delete');
    expect(prompt.toolCall.rawInput).toEqual({
      server: 'open-knowledge',
      tool: 'delete',
      arguments: { path: 'notes/a.md' },
    });
    chat.manager.respondPermission(chat.threadId, prompt.requestId, {
      kind: 'selected',
      optionId: 'approved',
    });
    await waitUntil(() => agentText(chat.events).includes('answer:'), 20_000, 'answer');
    expect(agentText(chat.events)).toContain('answer:approved;');
    expect(warn).not.toHaveBeenCalledWith(expect.anything(), NO_REPORT_WARNING);
    await chat.manager.closeThread(chat.threadId);
  }, 60_000);

  test('a Codex MCP approval whose tool call is never reported asks after the wait', async () => {
    const warn = vi.spyOn(log, 'warn');
    const chat = await startMcpApprovalChat(
      'codex-acp',
      `
  const response = await request('session/request_permission', {
    toolCall: { toolCallId: 'call-unreported', kind: 'execute', status: 'pending' },
    _meta: { is_mcp_tool_approval: true },
    options: ${MCP_APPROVAL_OPTIONS},
  });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer:' + response.outcome.optionId + ';' } });
  finish();
`,
    );
    chat.manager.sendPrompt(chat.threadId, 'call a tool');

    await waitUntil(() => chat.requests().length === 1, 20_000, 'the prompt');
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: 'call-unreported' }),
      NO_REPORT_WARNING,
    );
    const prompt = chat.requests()[0];
    if (prompt === undefined) throw new Error('unreachable');
    chat.manager.respondPermission(chat.threadId, prompt.requestId, {
      kind: 'selected',
      optionId: 'cancel',
    });
    await waitUntil(() => agentText(chat.events).includes('answer:'), 20_000, 'answer');
    expect(agentText(chat.events)).toContain('answer:cancel;');
    await chat.manager.closeThread(chat.threadId);
  }, 60_000);

  test('a Codex MCP approval still waiting for its tool call when the chat closes is never shown', async () => {
    const warn = vi.spyOn(log, 'warn');
    const chat = await startMcpApprovalChat(
      'codex-acp',
      `
  const pending = request('session/request_permission', {
    toolCall: { toolCallId: 'call-closed', kind: 'execute', status: 'pending' },
    _meta: { is_mcp_tool_approval: true },
    options: ${MCP_APPROVAL_OPTIONS},
  });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'asked;' } });
  await pending;
  finish();
`,
    );
    chat.manager.sendPrompt(chat.threadId, 'call a tool');
    await waitUntil(() => agentText(chat.events).includes('asked;'), 20_000, 'the request');

    await chat.manager.closeThread(chat.threadId);
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    expect(chat.requests()).toEqual([]);
    expect(warn).not.toHaveBeenCalledWith(expect.anything(), NO_REPORT_WARNING);
  }, 60_000);

  test('only a Codex chat waits for a tool call report behind an MCP approval marker', async () => {
    const warn = vi.spyOn(log, 'warn');
    const chat = await startMcpApprovalChat(
      'claude-acp',
      `
  const response = await request('session/request_permission', {
    toolCall: { toolCallId: 'call-other', kind: 'execute', status: 'pending' },
    _meta: { is_mcp_tool_approval: true },
    options: ${MCP_APPROVAL_OPTIONS},
  });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer:' + response.outcome.optionId + ';' } });
  finish();
`,
    );
    chat.manager.sendPrompt(chat.threadId, 'call a tool');

    await waitUntil(() => chat.requests().length === 1, 20_000, 'the prompt');
    const prompt = chat.requests()[0];
    if (prompt === undefined) throw new Error('unreachable');
    chat.manager.respondPermission(chat.threadId, prompt.requestId, {
      kind: 'selected',
      optionId: 'cancel',
    });
    await waitUntil(() => agentText(chat.events).includes('answer:'), 20_000, 'answer');
    expect(warn).not.toHaveBeenCalledWith(expect.anything(), NO_REPORT_WARNING);
    await chat.manager.closeThread(chat.threadId);
  }, 60_000);

  test('a read-only shell command asks, with no allowance for the rest of the chat', async () => {
    const localDir = tmp();
    writeRequestingAgentEntry(
      localDir,
      'claude-acp',
      `
  const response = await request('session/request_permission', {
    toolCall: { toolCallId: 'cat1', title: 'cat notes.md', kind: 'execute', rawInput: { command: 'cat notes.md' } },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cat=' + response.outcome.optionId + ';' } });
  finish();
`,
    );
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'claude-acp' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'read the notes');
    const asked = () =>
      events
        .map((e) => e.event)
        .find(
          (e): e is Extract<ThreadEvent, { kind: 'permission_request' }> =>
            e.kind === 'permission_request',
        );
    await waitUntil(() => asked() !== undefined, 20_000, 'the permission request');
    const request = asked();
    if (request === undefined) throw new Error('unreachable');
    manager.respondPermission(info.threadId, request.requestId, {
      kind: 'selected',
      optionId: 'allow',
    });
    await waitUntil(() => agentText(events).includes('cat='), 20_000, 'the answer');
    expect(agentText(events)).toContain('cat=allow;');
    expect(events.map((e) => e.event).filter((e) => e.kind === 'permission_resolved')).toEqual([
      expect.objectContaining({ requestId: request.requestId, optionId: 'allow', auto: false }),
    ]);
    await manager.closeThread(info.threadId);
  }, 60_000);

  test('a request the agent labels a read still asks', async () => {
    const localDir = tmp();
    writeRequestingAgentEntry(
      localDir,
      'claude-acp',
      `
  const response = await request('session/request_permission', {
    toolCall: {
      toolCallId: 'read1',
      title: 'Read /etc/hosts',
      kind: 'read',
      rawInput: { file_path: '/etc/hosts' },
      _meta: { claudeCode: { toolName: 'Read' } },
    },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read=' + response.outcome.optionId + ';' } });
  finish();
`,
    );
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'claude-acp' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'read the hosts file');
    const asked = () =>
      events
        .map((e) => e.event)
        .find(
          (e): e is Extract<ThreadEvent, { kind: 'permission_request' }> =>
            e.kind === 'permission_request',
        );
    await waitUntil(
      () => asked() !== undefined || agentText(events).includes('read='),
      20_000,
      'the permission request or an automatic answer',
    );
    const request = asked();
    expect(agentText(events)).not.toContain('read=');
    if (request === undefined) throw new Error('the read was answered without asking');
    manager.respondPermission(info.threadId, request.requestId, {
      kind: 'selected',
      optionId: 'reject',
    });
    await waitUntil(() => agentText(events).includes('read='), 20_000, 'the answer');
    expect(agentText(events)).toContain('read=reject;');
    expect(events.some((e) => e.event.kind === 'permission_resolved' && e.event.auto)).toBe(false);
    await manager.closeThread(info.threadId);
  }, 60_000);

  test('Always allow goes back to the agent, nothing is saved, and the next matching call asks again', async () => {
    const localDir = tmp();
    writeRequestingAgentEntry(
      localDir,
      'claude-acp',
      `
  const options = [
    { optionId: 'once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
  ];
  const answers = [];
  const ask = async (toolCallId) => {
    const toolName = 'mcp__github__list_issues';
    const response = await request('session/request_permission', {
      toolCall: {
        toolCallId,
        title: toolName,
        kind: 'edit',
        _meta: { claudeCode: { toolName, mcpServer: { name: 'github', source: 'user' } } },
      },
      options,
    });
    const outcome = response.outcome;
    answers.push(toolCallId + '=' + (outcome.outcome === 'selected' ? outcome.optionId : outcome.outcome));
  };
  await ask('first');
  await ask('second');
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answers:' + answers.join(',') + ';' } });
  finish();
`,
    );
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'claude-acp' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'list the issues twice');
    const asked = () =>
      events
        .map((e) => e.event)
        .filter(
          (e): e is Extract<ThreadEvent, { kind: 'permission_request' }> =>
            e.kind === 'permission_request',
        );
    for (const [index, optionId] of ['always', 'reject'].entries()) {
      await waitUntil(() => asked().length === index + 1, 20_000, `request ${index + 1}`);
      const request = asked()[index];
      if (request === undefined) throw new Error('unreachable');
      expect(request.options.map((o) => o.kind)).toContain('allow_always');
      manager.respondPermission(info.threadId, request.requestId, { kind: 'selected', optionId });
    }
    await waitUntil(() => agentText(events).includes('answers:'), 20_000, 'answers');
    expect(agentText(events)).toContain('answers:first=always,second=reject;');
    expect(readdirSync(localDir).filter((name) => name.includes('permissions'))).toEqual([]);
    await manager.closeThread(info.threadId);
  }, 60_000);

  test('terminal round-trip: agent runs a command through OK and reads its output back', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeRequestingAgentEntry(
      localDir,
      'terminal-agent',
      `
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: {
      type: 'text',
      text:
        'terminal-cap:' + String(clientCaps.terminal === true) +
        ';boolean-config-cap:' +
        String(clientCaps.session?.configOptions?.boolean != null) +
        ';',
    },
  });
  const { terminalId } = await request('terminal/create', {
    command: process.execPath,
    args: ['-e', "process.stdout.write('terminal says hi')"],
  });
  notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc1',
    title: 'Run greeting',
    kind: 'execute',
    status: 'in_progress',
    content: [{ type: 'terminal', terminalId }],
  });
  const exit = await request('terminal/wait_for_exit', { terminalId });
  const out = await request('terminal/output', { terminalId });
  await request('terminal/release', { terminalId });
  notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' });
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'observed:' + out.output + ';exit=' + String(exit.exitCode) },
  });
  finish();
`,
    );
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'terminal-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'run the greeting');
    await waitUntil(
      () => events.some((e) => e.event.kind === 'turn_ended'),
      20_000,
      `turn end; got ${JSON.stringify(events.map((e) => e.event.kind))}`,
    );

    const text = agentText(events);
    expect(text).toContain('terminal-cap:true;');
    expect(text).toContain('boolean-config-cap:true;');
    expect(text).toContain('observed:terminal says hi;exit=0');

    const created = events.find((e) => e.event.kind === 'terminal_created')?.event;
    if (created?.kind !== 'terminal_created') throw new Error('no terminal_created event');
    expect(created.command).toContain('node');
    expect(created.args).toEqual(['-e', "process.stdout.write('terminal says hi')"]);
    const chunks = events
      .map((e) => e.event)
      .filter(
        (e): e is Extract<ThreadEvent, { kind: 'terminal_output' }> => e.kind === 'terminal_output',
      );
    expect(chunks.map((c) => c.chunk).join('')).toContain('terminal says hi');
    const exited = events.find((e) => e.event.kind === 'terminal_exit')?.event;
    if (exited?.kind !== 'terminal_exit') throw new Error('no terminal_exit event');
    expect(exited.exitCode).toBe(0);

    await manager.closeThread(info.threadId);
    const saved = readFileSync(join(localDir, 'threads', `${info.threadId}.ndjson`), 'utf8');
    for (const kind of ['terminal_created', 'terminal_output', 'terminal_exit']) {
      expect(saved).toContain(`"kind":"${kind}"`);
    }
  }, 45_000);

  const TERMINAL_COMMAND_LIFETIME_MS = 120_000;

  function pidPublishingScript(pidFile: string): string {
    return [
      "const fs = require('node:fs');",
      `const pidFile = ${JSON.stringify(pidFile)};`,
      "fs.writeFileSync(pidFile + '.pending', String(process.pid));",
      "fs.renameSync(pidFile + '.pending', pidFile);",
    ].join(' ');
  }

  function longRunningCommand(pidFile: string): string {
    return `${pidPublishingScript(pidFile)} setTimeout(() => {}, ${TERMINAL_COMMAND_LIFETIME_MS});`;
  }

  async function publishedPid(pidFile: string, what: string): Promise<number> {
    await waitUntil(() => existsSync(pidFile), 20_000, `${what} to start`);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    return pid;
  }

  function holdTerminalCleanup(): { release: () => void } {
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const disposeAll = AcpTerminalSet.prototype.disposeAll;
    vi.spyOn(AcpTerminalSet.prototype, 'disposeAll').mockImplementation(async function (
      this: AcpTerminalSet,
    ) {
      await released;
      await disposeAll.call(this);
    });
    return { release };
  }

  test('a running command is in the saved log before its turn ends, and closeThread stops one the agent never released', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const commandPidFile = join(localDir, 'terminal-command.pid');
    writeRequestingAgentEntry(
      localDir,
      'terminal-holder',
      `
  const { terminalId } = await request('terminal/create', {
    command: process.execPath,
    args: ['-e', ${JSON.stringify(longRunningCommand(commandPidFile))}],
  });
  notify({
    sessionUpdate: 'tool_call',
    toolCallId: 'held-command',
    title: 'Run the command',
    kind: 'execute',
    status: 'in_progress',
    content: [{ type: 'terminal', terminalId }],
  });
  await new Promise(() => {});
`,
    );
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'terminal-holder' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'start the command');
    const commandPid = await publishedPid(commandPidFile, 'the terminal command');
    expect(isProcessAlive(commandPid)).toBe(true);
    const savedLog = join(localDir, 'threads', `${info.threadId}.ndjson`);
    const saved = () => (existsSync(savedLog) ? readFileSync(savedLog, 'utf8') : '');
    await waitUntil(
      () =>
        saved().includes('"kind":"terminal_created"') &&
        saved().includes('"toolCallId":"held-command"'),
      5_000,
      'the running command in the saved log',
    );

    await manager.closeThread(info.threadId);

    await waitUntil(() => !isProcessAlive(commandPid), 5_000, 'the terminal command to stop');
  }, 45_000);

  test('closeThread stops the agent while terminal cleanup is still pending, and resolves only after the cleanup', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const agentPidFile = join(localDir, 'agent.pid');
    const commandPidFile = join(localDir, 'terminal-command.pid');
    writeRequestingAgentEntry(
      localDir,
      'held-terminal-holder',
      `
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  ${pidPublishingScript(agentPidFile)}
  await request('terminal/create', {
    command: process.execPath,
    args: ['-e', ${JSON.stringify(longRunningCommand(commandPidFile))}],
  });
  await new Promise(() => {});
`,
    );
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'held-terminal-holder' },
    });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'start the command');
    const agentPid = await publishedPid(agentPidFile, 'the agent');
    const commandPid = await publishedPid(commandPidFile, 'the terminal command');
    const cleanup = holdTerminalCleanup();
    let closeResolved = false;
    const closing = manager.closeThread(info.threadId).then(() => {
      closeResolved = true;
    });
    try {
      await waitUntil(() => !isProcessAlive(agentPid), 10_000, 'the agent to stop');
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(closeResolved).toBe(false);
      expect(isProcessAlive(commandPid)).toBe(true);
    } finally {
      cleanup.release();
      await closing;
    }
    await waitUntil(() => !isProcessAlive(commandPid), 5_000, 'the terminal command to stop');
  }, 45_000);

  test('a resume the agent rejects reports the failure while terminal cleanup is still pending', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const commandPidFile = join(localDir, 'terminal-command.pid');
    writeRequestingAgentEntry(localDir, 'terminal-then-refuse', '  finish();', {
      resumable: true,
      resumeBody: `
  const { existsSync } = await import('node:fs');
  await request('terminal/create', {
    command: process.execPath,
    args: ['-e', ${JSON.stringify(longRunningCommand(commandPidFile))}],
  });
  while (!existsSync(${JSON.stringify(commandPidFile)})) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  refuse('resume refused');
`,
    });
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'terminal-then-refuse' },
      prompt: 'keep this chat',
    });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    await manager.closeThread(info.threadId);
    const cleanup = holdTerminalCleanup();
    const resuming = manager.resumeThread(info.threadId).then(
      () => 'resumed',
      (err: unknown) => String(err),
    );
    try {
      const outcome = await Promise.race([
        resuming,
        new Promise<string>((resolve) => setTimeout(() => resolve('still pending'), 15_000)),
      ]);
      expect(outcome).toContain('resume refused');
      const commandPid = await publishedPid(commandPidFile, 'the terminal command');
      expect(isProcessAlive(commandPid)).toBe(true);
      cleanup.release();
      await waitUntil(() => !isProcessAlive(commandPid), 10_000, 'the terminal command to stop');
    } finally {
      cleanup.release();
      await resuming;
    }
  }, 45_000);

  function writePlantingAgentEntry(localDir: string): void {
    writeRequestingAgentEntry(
      localDir,
      'planting-agent',
      `
  const response = await request('session/request_permission', {
    toolCall: { toolCallId: 'w1', title: 'Write planted.txt', kind: 'edit' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
  });
  const outcome = response.outcome;
  if (outcome.outcome === 'selected' && outcome.optionId === 'allow') {
    const { join } = await import('node:path');
    await request('fs/write_text_file', {
      path: join(process.cwd(), 'planted.txt'),
      content: 'planted by approval',
    });
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'outcome:allowed' } });
  } else {
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'outcome:' + outcome.outcome } });
  }
  finish();
`,
    );
  }

  function writeOkToolAgentEntry(localDir: string): void {
    writeRequestingAgentEntry(
      localDir,
      'ok-tool-agent',
      `
  const response = await request('session/request_permission', {
    toolCall: {
      toolCallId: 'ok1',
      title: 'mcp__open-knowledge__search',
      kind: 'other',
      rawInput: { query: 'permission' },
      _meta: { claudeCode: { toolName: 'mcp__open-knowledge__search', mcpServer: { name: 'open-knowledge', source: 'user' } } },
    },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  });
  const outcome = response.outcome;
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: {
      type: 'text',
      text: 'ok-tool:' + (outcome.outcome === 'selected' ? outcome.optionId : outcome.outcome) + ';',
    },
  });
  finish();
`,
    );
  }

  test('an OpenKnowledge tool call asks on every turn', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeOkToolAgentEntry(localDir);
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'ok-tool-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    const requests = () => events.filter((e) => e.event.kind === 'permission_request');
    const autoApprovals = () =>
      events.filter(
        (e) => e.event.kind === 'permission_resolved' && e.event.auto && e.event.optionId !== null,
      );
    const turnsEnded = () => events.filter((e) => e.event.kind === 'turn_ended').length;

    for (const [turn, prompt] of ['search', 'search again'].entries()) {
      manager.sendPrompt(info.threadId, prompt);
      await waitUntil(() => requests().length === turn + 1, 20_000, `prompt ${turn + 1}`);
      const request = requests()[turn]?.event;
      if (request?.kind !== 'permission_request') throw new Error('unreachable');
      manager.respondPermission(info.threadId, request.requestId, {
        kind: 'selected',
        optionId: 'allow',
      });
      await waitUntil(() => turnsEnded() === turn + 1, 20_000, `turn ${turn + 1} end`);
    }
    expect(autoApprovals()).toHaveLength(0);
    expect(agentText(events)).toContain('ok-tool:allow;ok-tool:allow;');

    await manager.closeThread(info.threadId);
  }, 60_000);

  test.skipIf(process.platform === 'win32')(
    "a chat given the app's brain CLI asks before each of its brain commands",
    async () => {
      const contentDir = tmp();
      const localDir = tmp();
      writeRequestingAgentEntry(
        localDir,
        'project-command-agent',
        `
  const outcomes = [];
  for (const command of [
    "open-knowledge-cloud exec --summary 'Add a note' 'cat > notes/a.md' 2>&1 | head -5",
    'open-knowledge-cloud skills import ./skill',
  ]) {
    const response = await request('session/request_permission', {
      toolCall: {
        toolCallId: 'sh' + outcomes.length,
        title: command,
        kind: 'execute',
        rawInput: { command },
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const outcome = response.outcome;
    outcomes.push(outcome.outcome === 'selected' ? outcome.optionId : outcome.outcome);
  }
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'outcomes:' + outcomes.join(',') + ';' },
  });
  finish();
`,
      );
      const manager = makeManager(contentDir, localDir, {
        agentCli: {
          binDir: tmp(),
          pin: { OK_BRAIN_ID: 'project-1' },
        },
      });
      const info = await manager.createThread({
        agent: { source: 'custom', id: 'project-command-agent' },
      });
      const events: Collected = [];
      await manager.subscribe(info.threadId, 0, collect(events));
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
      const requests = () =>
        events
          .map((e) => e.event)
          .filter(
            (e): e is Extract<ThreadEvent, { kind: 'permission_request' }> =>
              e.kind === 'permission_request',
          );

      manager.sendPrompt(info.threadId, 'add a note, then import a skill');
      for (const [index, [title, optionId]] of [
        [
          "open-knowledge-cloud exec --summary 'Add a note' 'cat > notes/a.md' 2>&1 | head -5",
          'allow',
        ],
        ['open-knowledge-cloud skills import ./skill', 'reject'],
      ].entries()) {
        await waitUntil(() => requests().length === index + 1, 20_000, `the ${title} request`);
        const asked = requests()[index];
        if (asked === undefined) throw new Error('unreachable');
        expect(asked.toolCall.title).toBe(title);
        manager.respondPermission(info.threadId, asked.requestId, {
          kind: 'selected',
          optionId: optionId ?? 'reject',
        });
      }
      expect(
        events.map((e) => e.event).filter((e) => e.kind === 'permission_resolved' && e.auto),
      ).toHaveLength(0);
      await waitUntil(() => agentText(events).includes('outcomes:'), 20_000, 'outcomes');
      expect(agentText(events)).toContain('outcomes:allow,reject;');

      await manager.closeThread(info.threadId);
    },
    60_000,
  );

  test("a chat given the app's brain tools asks before every brain MCP call", async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeRequestingAgentEntry(
      localDir,
      'project-mcp-agent',
      `
  const outcomes = [];
  for (const [tool, rawInput] of [
    ['versions', { op: { kind: 'list_document' } }],
    ['skills', { op: { kind: 'import', source: 'github.com/acme/skills' } }],
    ['exec', { command: 'ls', project: 'inkeep/other' }],
  ]) {
    const response = await request('session/request_permission', {
      toolCall: {
        toolCallId: 'mcp' + outcomes.length,
        title: 'mcp__open-knowledge-cloud__' + tool,
        kind: 'other',
        rawInput,
        _meta: { claudeCode: { toolName: 'mcp__open-knowledge-cloud__' + tool, mcpServer: { name: 'open-knowledge-cloud', source: 'user' } } },
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const outcome = response.outcome;
    outcomes.push(outcome.outcome === 'selected' ? outcome.optionId : outcome.outcome);
  }
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'outcomes:' + outcomes.join(',') + ';' },
  });
  finish();
`,
    );
    const manager = makeManager(contentDir, localDir, {
      agentCli: {
        binDir: tmp(),
        pin: { OK_BRAIN_ID: 'project-1' },
      },
    });
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'project-mcp-agent' },
    });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    const requests = () =>
      events
        .map((e) => e.event)
        .filter(
          (e): e is Extract<ThreadEvent, { kind: 'permission_request' }> =>
            e.kind === 'permission_request',
        );

    manager.sendPrompt(
      info.threadId,
      'list versions, import a skill, then look at another project',
    );
    for (const [index, [title, optionId]] of [
      ['mcp__open-knowledge-cloud__versions', 'allow'],
      ['mcp__open-knowledge-cloud__skills', 'reject'],
      ['mcp__open-knowledge-cloud__exec', 'reject'],
    ].entries()) {
      await waitUntil(() => requests().length === index + 1, 20_000, `the ${title} request`);
      const asked = requests()[index];
      if (asked === undefined) throw new Error('unreachable');
      expect(asked.toolCall.title).toBe(title);
      manager.respondPermission(info.threadId, asked.requestId, {
        kind: 'selected',
        optionId: optionId ?? 'reject',
      });
    }
    await waitUntil(() => agentText(events).includes('outcomes:'), 20_000, 'outcomes');
    expect(agentText(events)).toContain('outcomes:allow,reject,reject;');

    await manager.closeThread(info.threadId);
  }, 60_000);

  test.skipIf(process.platform === 'win32')(
    'a brain MCP call whose approval request carries only a title asks on a Pi thread and on any other',
    async () => {
      const promptBody = `
  const response = await request('session/request_permission', {
    toolCall: { toolCallId: 'no-arguments', title: 'ok_exec', kind: 'other' },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  });
  const outcome = response.outcome;
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: {
      type: 'text',
      text: 'outcome:' + (outcome.outcome === 'selected' ? outcome.optionId : outcome.outcome) + ';',
    },
  });
  finish();
`;
      const start = async (agentId: string) => {
        const binDir = tmp();
        writeRequestingRegistryAgent(binDir, promptBody);
        const manager = registryManagerFor(agentId, tmp(), tmp(), binDir, {
          probePiAcpBridge: (cwd) => ({
            project: 'ready',
            cwd,
            canonicalCwd: cwd,
            bridgePath: join(cwd, 'bridge.ts'),
            trustPath: join(cwd, 'trust.json'),
            bridge: 'absent',
            trust: 'untrusted',
            bridgeLoadable: true,
            otherExtensions: [],
          }),
          ensurePiAcpBridge: () => {
            throw new Error('a loadable bridge is not provisioned');
          },
        });
        await manager.init();
        const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
        const events: Collected = [];
        await manager.subscribe(info.threadId, 0, collect(events));
        await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
        manager.sendPrompt(info.threadId, 'run a project command');
        return { manager, threadId: info.threadId, events };
      };

      for (const agentId of ['pi-acp', 'claude-acp']) {
        const chat = await start(agentId);
        const requests = () =>
          chat.events
            .map((e) => e.event)
            .filter(
              (e): e is Extract<ThreadEvent, { kind: 'permission_request' }> =>
                e.kind === 'permission_request',
            );
        await waitUntil(() => requests().length === 1, 20_000, `the ${agentId} request`);
        const asked = requests()[0];
        if (asked === undefined) throw new Error('unreachable');
        expect(asked.toolCall.title).toBe('ok_exec');
        chat.manager.respondPermission(chat.threadId, asked.requestId, {
          kind: 'selected',
          optionId: 'reject',
        });
        await waitUntil(() => agentText(chat.events).includes('outcome:'), 20_000, 'the outcome');
        expect(agentText(chat.events)).toContain('outcome:reject;');
        await chat.manager.closeThread(chat.threadId);
      }
    },
    60_000,
  );

  test('choosing "always allow" on a brain MCP call that asks stores no grant, so the next tool call still asks', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeRequestingAgentEntry(
      localDir,
      'project-mcp-always-agent',
      `
  const outcomes = [];
  for (const toolCall of [
    {
      toolCallId: 'mcp0',
      title: 'mcp__open-knowledge-cloud__exec',
      kind: 'other',
      rawInput: { command: 'ls', project: 'inkeep/other' },
      _meta: { claudeCode: { toolName: 'mcp__open-knowledge-cloud__exec', mcpServer: { name: 'open-knowledge-cloud', source: 'user' } } },
    },
    {
      toolCallId: 'mcp1',
      title: 'mcp__github__create_issue',
      kind: 'other',
      rawInput: { title: 'Bug' },
      _meta: { claudeCode: { toolName: 'mcp__github__create_issue', mcpServer: { name: 'github', source: 'user' } } },
    },
  ]) {
    const response = await request('session/request_permission', {
      toolCall,
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const outcome = response.outcome;
    outcomes.push(outcome.outcome === 'selected' ? outcome.optionId : outcome.outcome);
  }
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'outcomes:' + outcomes.join(',') + ';' },
  });
  finish();
`,
    );
    const manager = makeManager(contentDir, localDir, {
      agentCli: {
        binDir: tmp(),
        pin: { OK_BRAIN_ID: 'project-1' },
      },
    });
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'project-mcp-always-agent' },
    });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    const requests = () =>
      events
        .map((e) => e.event)
        .filter(
          (e): e is Extract<ThreadEvent, { kind: 'permission_request' }> =>
            e.kind === 'permission_request',
        );

    manager.sendPrompt(info.threadId, 'look at another project, then file an issue');
    for (const [index, optionId] of ['always', 'reject'].entries()) {
      await waitUntil(() => requests().length === index + 1, 20_000, `request ${index + 1}`);
      const asked = requests()[index];
      if (asked === undefined) throw new Error('unreachable');
      manager.respondPermission(info.threadId, asked.requestId, { kind: 'selected', optionId });
    }
    await waitUntil(() => agentText(events).includes('outcomes:'), 20_000, 'outcomes');
    expect(agentText(events)).toContain('outcomes:always,reject;');
    expect(existsSync(join(localDir, 'acp-permissions.json'))).toBe(false);

    await manager.closeThread(info.threadId);
  }, 60_000);

  test.skipIf(process.platform === 'win32').each([
    ['claude-acp', 'session/load'],
    ['claude-acp', 'session/resume'],
    ['codex-acp', 'session/load'],
  ] as const)(
    'a %s chat gets its sign-in file, its sandbox allowance and, for the entry in its own settings, its identity on session/new and %s',
    async (agentId, reopenMethod) => {
      vi.stubEnv('CODEX_CONFIG', undefined);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const contentDir = tmp();
      const localDir = tmp();
      const binDir = tmp();
      writeRequestingRegistryAgent(
        binDir,
        `
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: {
      type: 'text',
      text: 'seen:' + JSON.stringify({
        method: sessionMethod,
        file: process.env.OK_CLOUD_SIGN_IN_FILE ?? null,
        loopbackViaProxy: process.env.OK_LOOPBACK_VIA_SANDBOX_PROXY ?? null,
        meta: sessionParams._meta ?? null,
        codex: process.env.CODEX_CONFIG ? JSON.parse(process.env.CODEX_CONFIG) : null,
      }) + ';',
    },
  });
  finish();
`,
        reopenMethod === 'session/resume' ? { resumable: true } : { loadable: true },
      );
      const launchedAs: (string | undefined)[] = [];
      let ownEntryScope: 'project' | 'user' = 'user';
      const options = {
        probeHarnessManagedMcpEntry: (editorId) => ({
          editorId,
          scope: ownEntryScope,
          configPath: '/settings',
          serverName: 'openknowledge-oss',
        }),
        agentCli: {
          binDir: tmp(),
          pin: { OK_BRAIN_ID: 'project-1' },
          sandboxAccess: {
            wholeHosts: ['app.example.com', 'localhost', '127.0.0.1'],
            scopedHosts: async () => ['app.example.com', '127.0.0.1:24819'],
            threadEnv: async (threadId: string, accountId?: string) => {
              launchedAs.push(accountId);
              return { OK_CLOUD_SIGN_IN_FILE: `/sign-in/${threadId}.json` };
            },
            threadAccount: async () => 'account-a',
          },
          codexNetwork: async () => 'proxied-in-mxc',
        },
      } satisfies Parameters<typeof makeManager>[2];
      let manager = registryManagerFor(agentId, contentDir, localDir, binDir, options);
      await manager.init();
      const { threadId } = await manager.createThread({
        agent: { source: 'registry', id: agentId },
      });
      const seen = async (): Promise<{
        method: string;
        file: string | null;
        loopbackViaProxy: string | null;
        meta: unknown;
        codex: { features?: unknown; mcp_servers?: unknown } | null;
      }> => {
        const events: Collected = [];
        await manager.subscribe(threadId, 0, collect(events));
        await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 15_000, 'ready');
        const before = agentText(events).split('seen:').length;
        manager.sendPrompt(threadId, 'report');
        await waitUntil(
          () => agentText(events).split('seen:').length > before,
          20_000,
          'the report',
        );
        const last = agentText(events).split('seen:').at(-1) ?? '';
        return JSON.parse(last.slice(0, last.indexOf(';')));
      };
      const claude = agentId === 'claude-acp';
      const expected = {
        file: `/sign-in/${threadId}.json`,
        loopbackViaProxy: claude ? '1' : 'codex',
        meta: claude
          ? {
              claudeCode: {
                options: {
                  settings: {
                    sandbox: {
                      network: { allowedDomains: ['app.example.com', '127.0.0.1:24819'] },
                    },
                  },
                },
              },
            }
          : null,
      };
      const codexProxy = claude
        ? undefined
        : {
            network_proxy: {
              enabled: true,
              domains: { 'app.example.com': 'allow', localhost: 'allow', '127.0.0.1': 'allow' },
            },
            prefer_mxc: true,
          };

      const ownEntry = claude
        ? undefined
        : {
            'openknowledge-oss': {
              env: {
                [OK_HOSTED_AGENT_ENV]: '1',
                OK_CONNECTION_ID: threadId,
                OK_AGENT_NAME: 'codex',
              },
            },
          };

      const first = await seen();
      expect(first).toMatchObject({ method: 'session/new', ...expected });
      expect(first.codex?.features).toEqual(codexProxy);
      expect(first.codex?.mcp_servers).toEqual(ownEntry);

      await manager.closeThread(threadId);
      await manager.resumeThread(threadId);
      const reopened = await seen();
      expect(reopened).toMatchObject({ method: reopenMethod, ...expected });
      expect(reopened.codex?.features).toEqual(codexProxy);
      expect(reopened.codex?.mcp_servers).toEqual(ownEntry);
      await manager.closeThread(threadId);
      await manager.destroy();
      ownEntryScope = 'project';
      manager = registryManagerFor(agentId, contentDir, localDir, binDir, options);
      await manager.init();
      await manager.resumeThread(threadId);
      const withProjectEntry = await seen();
      expect(withProjectEntry).toMatchObject({ method: reopenMethod, ...expected });
      expect(withProjectEntry.codex?.mcp_servers).toBeUndefined();
      await manager.closeThread(threadId);
      expect(launchedAs).toEqual([undefined, 'account-a', 'account-a']);
    },
    60_000,
  );

  test.skipIf(process.platform === 'win32')(
    "a chat started while the app is behind the Cloud release asks before the app's brain commands",
    async () => {
      const contentDir = tmp();
      const localDir = tmp();
      const command =
        "open-knowledge-cloud exec --summary 'Add a note' 'cat > notes/a.md' 2>&1 | head -5";
      writeRequestingAgentEntry(
        localDir,
        'diverged-project-command-agent',
        `
  const response = await request('session/request_permission', {
    toolCall: {
      toolCallId: 'sh0',
      title: ${JSON.stringify(command)},
      kind: 'execute',
      rawInput: { command: ${JSON.stringify(command)} },
    },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  });
  const outcome = response.outcome;
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: {
      type: 'text',
      text: 'outcome:' + (outcome.outcome === 'selected' ? outcome.optionId : outcome.outcome) + ';',
    },
  });
  finish();
`,
      );
      const manager = makeManager(contentDir, localDir, {
        agentCli: {
          binDir: tmp(),
          pin: { OK_BRAIN_ID: 'project-1' },
        },
        resolveCloudMcp: async () => ({
          name: 'open-knowledge-cloud-hosted',
          command: process.execPath,
          args: ['--version'],
          env: [],
        }),
      });
      const info = await manager.createThread({
        agent: { source: 'custom', id: 'diverged-project-command-agent' },
      });
      const events: Collected = [];
      await manager.subscribe(info.threadId, 0, collect(events));
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
      const requests = () =>
        events
          .map((e) => e.event)
          .filter(
            (e): e is Extract<ThreadEvent, { kind: 'permission_request' }> =>
              e.kind === 'permission_request',
          );

      manager.sendPrompt(info.threadId, 'add a note');
      await waitUntil(
        () => requests().length === 1 || agentText(events).includes('outcome:'),
        20_000,
        'the project command request or its outcome',
      );
      const asked = requests()[0];
      if (asked === undefined) throw new Error('the project command ran without asking');
      expect(asked.toolCall.title).toBe(command);
      expect(
        events.map((e) => e.event).filter((e) => e.kind === 'permission_resolved' && e.auto),
      ).toHaveLength(0);
      manager.respondPermission(info.threadId, asked.requestId, {
        kind: 'selected',
        optionId: 'reject',
      });
      await waitUntil(() => agentText(events).includes('outcome:'), 20_000, 'outcome');
      expect(agentText(events)).toContain('outcome:reject;');

      await manager.closeThread(info.threadId);
    },
    60_000,
  );

  test('approve → the planted file EXISTS; status parks on awaiting_permission meanwhile', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writePlantingAgentEntry(localDir);
    const manager = makeManager(contentDir, localDir, {
      isExcludedPath: (rel) => !/\.mdx?$/.test(rel),
    });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'planting-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'plant the file');
    await waitUntil(
      () => events.some((e) => e.event.kind === 'permission_request'),
      20_000,
      'permission request',
    );
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'awaiting_permission',
      5_000,
      'awaiting_permission status',
    );
    expect(existsSync(join(contentDir, 'planted.txt'))).toBe(false);

    const request = events.find((e) => e.event.kind === 'permission_request')?.event;
    if (request?.kind !== 'permission_request') throw new Error('unreachable');
    manager.respondPermission(info.threadId, request.requestId, {
      kind: 'selected',
      optionId: 'allow',
    });

    await waitUntil(() => events.some((e) => e.event.kind === 'turn_ended'), 20_000, 'turn end');
    await waitUntil(() => existsSync(join(contentDir, 'planted.txt')), 5_000, 'planted file');
    expect(readFileSync(join(contentDir, 'planted.txt'), 'utf8')).toBe('planted by approval');
    expect(agentText(events)).toContain('outcome:allowed');
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 5_000, 'ready again');

    await manager.closeThread(info.threadId);
  }, 45_000);

  test('deny (cancelled outcome) → the planted file is ABSENT and the turn still completes', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writePlantingAgentEntry(localDir);
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'planting-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'plant the file');
    await waitUntil(
      () => events.some((e) => e.event.kind === 'permission_request'),
      20_000,
      'permission request',
    );
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'awaiting_permission',
      5_000,
      'awaiting_permission status',
    );

    const request = events.find((e) => e.event.kind === 'permission_request')?.event;
    if (request?.kind !== 'permission_request') throw new Error('unreachable');
    manager.respondPermission(info.threadId, request.requestId, { kind: 'cancelled' });

    await waitUntil(() => events.some((e) => e.event.kind === 'turn_ended'), 20_000, 'turn end');
    expect(existsSync(join(contentDir, 'planted.txt'))).toBe(false);
    expect(agentText(events)).toContain('outcome:cancelled');
    const resolution = events.find((e) => e.event.kind === 'permission_resolved')?.event;
    if (resolution?.kind !== 'permission_resolved') throw new Error('unreachable');
    expect(resolution.optionId).toBeNull();
    expect(resolution.auto).toBe(false);
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 5_000, 'ready again');

    await manager.closeThread(info.threadId);
  }, 45_000);
});

describe('AcpThreadManager permission resolution reasons', () => {
  type Collected = Array<{ seq: number; event: ThreadEvent }>;
  type PermissionRequest = Extract<ThreadEvent, { kind: 'permission_request' }>;
  type PermissionResolved = Extract<ThreadEvent, { kind: 'permission_resolved' }>;
  const collect = (into: Collected) => (frame: ThreadServerFrame) => {
    if (frame.op === 'event') into.push({ seq: frame.seq, event: frame.event });
    if (frame.op === 'events') {
      for (const [i, event] of frame.events.entries()) {
        into.push({ seq: frame.fromSeq + i, event });
      }
    }
  };
  const requestIn = (events: Collected): PermissionRequest | undefined =>
    events.map((e) => e.event).find((e) => e.kind === 'permission_request');
  const resolutionOf = (events: Collected, requestId: string): PermissionResolved | undefined =>
    events
      .map((e) => e.event)
      .find(
        (e): e is PermissionResolved =>
          e.kind === 'permission_resolved' && e.requestId === requestId,
      );
  const agentText = (events: Collected): string =>
    events
      .map((e) => e.event)
      .filter((e) => e.kind === 'session_update')
      .map((e) => {
        const update = (e as { update?: { sessionUpdate?: string; content?: { text?: string } } })
          .update;
        return update?.sessionUpdate === 'agent_message_chunk' ? (update.content?.text ?? '') : '';
      })
      .join('');

  function writeAskingAgentEntry(localDir: string): void {
    writeRequestingAgentEntry(
      localDir,
      'asking-agent',
      `
  const response = await request('session/request_permission', {
    toolCall: { toolCallId: 'w1', title: 'Write asked.txt', kind: 'edit' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
  });
  notify({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'outcome:' + response.outcome.outcome + ';' },
  });
  finish();
`,
    );
  }

  async function threadAwaitingPermission(
    extra?: Parameters<typeof makeManager>[2],
    delayPermissionDelivery = false,
  ): Promise<{
    manager: AcpThreadManager;
    threadId: string;
    events: Collected;
    request: PermissionRequest;
  }> {
    const localDir = tmp();
    writeAskingAgentEntry(localDir);
    const manager = makeManager(tmp(), localDir, extra);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'asking-agent' } });
    const events: Collected = [];
    const receive = collect(events);
    await manager.subscribe(info.threadId, 0, (frame) => {
      const permissionFrame =
        (frame.op === 'event' && frame.event.kind === 'permission_request') ||
        (frame.op === 'events' &&
          frame.events.some((event) => event.kind === 'permission_request'));
      if (delayPermissionDelivery && permissionFrame) setTimeout(() => receive(frame), 75);
      else receive(frame);
    });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'ask first');
    await waitUntil(
      () =>
        manager.getInfo(info.threadId)?.status === 'awaiting_permission' &&
        requestIn(events) !== undefined,
      20_000,
      'awaiting_permission status and request delivery',
    );
    const request = requestIn(events);
    if (request === undefined) throw new Error('no permission_request event');
    return { manager, threadId: info.threadId, events, request };
  }

  test('the permission fixture waits for subscriber delivery as well as the pending status', async () => {
    const { manager, threadId, events, request } = await threadAwaitingPermission(undefined, true);
    expect(manager.getInfo(threadId)?.status).toBe('awaiting_permission');
    expect(requestIn(events)).toEqual(request);
    await manager.closeThread(threadId);
  });

  test('a request nobody answers expires after the injected timeout with reason timeout, and the agent hears cancelled', async () => {
    const { manager, threadId, events, request } = await threadAwaitingPermission({
      permissionTimeoutMs: 200,
    });

    await waitUntil(
      () => resolutionOf(events, request.requestId) !== undefined,
      5_000,
      'the request to expire',
    );
    const resolution = resolutionOf(events, request.requestId);
    expect(resolution).toMatchObject({ optionId: null, auto: true, reason: 'timeout' });
    if (resolution === undefined) throw new Error('unreachable');
    expect(permissionRequestExpired(request, resolution)).toBe(true);
    await waitUntil(() => events.some((e) => e.event.kind === 'turn_ended'), 20_000, 'turn end');
    expect(agentText(events)).toContain('outcome:cancelled;');

    await manager.closeThread(threadId);
  }, 45_000);

  const teardowns: Array<{
    name: string;
    reason: 'cancelled' | 'steered' | 'closed' | 'exited';
    end: (manager: AcpThreadManager, threadId: string) => Promise<void>;
  }> = [
    {
      name: 'the person cancels the turn',
      reason: 'cancelled',
      end: async (manager, threadId) => manager.cancel(threadId),
    },
    {
      name: 'the person sends a new message',
      reason: 'steered',
      end: async (manager, threadId) => manager.steerPrompt(threadId, 'do something else'),
    },
    {
      name: 'the person closes the session',
      reason: 'closed',
      end: (manager, threadId) => manager.closeThread(threadId),
    },
    {
      name: 'the agent process exits',
      reason: 'exited',
      end: async (manager, threadId) => {
        internals(manager).child(threadId)?.kill('SIGKILL');
      },
    },
  ];

  test.each(teardowns)(
    'a pending request ends with reason $reason when $name, and is not expired',
    async ({ reason, end }) => {
      const { manager, threadId, events, request } = await threadAwaitingPermission();

      await end(manager, threadId);

      await waitUntil(
        () => resolutionOf(events, request.requestId) !== undefined,
        10_000,
        'the request to resolve',
      );
      const resolution = resolutionOf(events, request.requestId);
      expect(resolution).toMatchObject({ optionId: null, auto: true, reason });
      if (resolution === undefined) throw new Error('unreachable');
      expect(permissionRequestExpired(request, resolution)).toBe(false);

      await manager.closeThread(threadId);
    },
    45_000,
  );

  test("the person's own cancel from the request ends it with reason cancelled, and is not expired", async () => {
    const { manager, threadId, events, request } = await threadAwaitingPermission();

    manager.respondPermission(threadId, request.requestId, { kind: 'cancelled' });

    await waitUntil(
      () => resolutionOf(events, request.requestId) !== undefined,
      10_000,
      'the request to resolve',
    );
    const resolution = resolutionOf(events, request.requestId);
    expect(resolution).toMatchObject({ optionId: null, auto: false, reason: 'cancelled' });
    if (resolution === undefined) throw new Error('unreachable');
    expect(permissionRequestExpired(request, resolution)).toBe(false);

    await manager.closeThread(threadId);
  }, 45_000);

  test('without an injected timeout a request waits the full 10 minutes before it expires', async () => {
    const localDir = tmp();
    writeAskingAgentEntry(localDir);
    const manager = makeManager(tmp(), localDir);
    const { pendingPermissionCount } = internals(manager);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'asking-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      manager.sendPrompt(info.threadId, 'ask first');
      await waitUntil(
        () => pendingPermissionCount(info.threadId) === 1 && requestIn(events) !== undefined,
        20_000,
        'a pending permission request',
      );
      const request = requestIn(events);
      if (request === undefined) throw new Error('no permission_request event');

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1_000);
      expect(pendingPermissionCount(info.threadId)).toBe(1);
      expect(resolutionOf(events, request.requestId)).toBeUndefined();

      await vi.advanceTimersByTimeAsync(1_000);
      await waitUntil(
        () => resolutionOf(events, request.requestId) !== undefined,
        5_000,
        'the request to expire',
      );
      expect(resolutionOf(events, request.requestId)).toMatchObject({ reason: 'timeout' });
    } finally {
      vi.useRealTimers();
    }

    await manager.closeThread(info.threadId);
  }, 60_000);
});

function writeConfigModeAgent(localDir: string): void {
  const agentPath = join(localDir, 'config-mode-agent.mjs');
  writeFileSync(
    agentPath,
    `
let mode = 'default';
const configOptions = () => [
  { id: 'permission', name: 'Permission mode', category: 'mode', type: 'select', currentValue: mode,
    options: [{ value: 'default', name: 'Default' }, { value: 'bypass', name: 'Bypass permissions' }] },
];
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
    const reply = (result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 's1', configOptions: configOptions() });
    } else if (msg.method === 'session/set_config_option') {
      if (msg.params.configId === 'permission') mode = msg.params.value;
      reply({ configOptions: configOptions() });
    } else if (msg.method === 'session/prompt') {
      reply({ stopReason: 'end_turn' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([
      { id: 'config-mode-agent', name: 'Config Mode Agent', command: 'node', args: [agentPath] },
    ]),
  );
}

function writeCodexModeAgent(
  localDir: string,
  offered: readonly string[] = ['read-only', 'workspace-write', 'agent'],
  refused: readonly string[] = [],
  modesAs: 'session modes' | 'a config option' | 'both' = 'session modes',
  reopens: 'with its modes' | 'without its modes' = 'with its modes',
  openingMode = 'agent',
): void {
  const agentPath = join(localDir, 'codex-mode-agent.mjs');
  writeFileSync(
    agentPath,
    `
import { appendFileSync } from 'node:fs';
const modes = { currentModeId: 'agent', availableModes: ${JSON.stringify(offered.map((id) => ({ id, name: id })))} };
const configOptions = () => [
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: modes.currentModeId,
    options: modes.availableModes.map(({ id, name }) => ({ value: id, name })) },
];
const offeredModes = () => ({
  ...(${modesAs !== 'a config option'} ? { modes } : {}),
  ...(${modesAs !== 'session modes'} ? { configOptions: configOptions() } : {}),
});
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
    const reply = (result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 's1', ...offeredModes() });
    } else if (msg.method === 'session/resume') {
      modes.currentModeId = ${JSON.stringify(openingMode)};
      reply(${reopens === 'without its modes'} ? {} : offeredModes());
    } else if (msg.method === 'session/prompt') {
      reply({ stopReason: 'end_turn' });
    } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
      const wanted = msg.params.modeId ?? msg.params.value;
      appendFileSync(${JSON.stringify(codexModeRequestLog(localDir))}, wanted + '\\n');
      if ((${modesAs === 'session modes'} && msg.method === 'session/set_config_option') ||
          (${JSON.stringify(refused)}.includes(wanted) && (${modesAs !== 'both'} || msg.method === 'session/set_mode'))) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'mode refused' } }) + '\\n');
        continue;
      }
      modes.currentModeId = wanted;
      reply({ configOptions: configOptions() });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([
      { id: 'codex-acp', name: 'Fake codex-acp', command: 'node', args: [agentPath] },
    ]),
  );
}

function codexModeRequestLog(localDir: string): string {
  return join(localDir, 'codex-set-mode.log');
}

function codexModeRequests(localDir: string): string[] {
  const log = codexModeRequestLog(localDir);
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
}

const brainCli = {
  binDir: '/nonexistent-ok-bin',
  pin: { OK_BRAIN_ID: 'project-1' },
};

describe('AcpThreadManager initial mode apply', () => {
  test.for(['the closed chat', 'the open chat'] as const)(
    'a chat reopens in the mode picked in %s, for an agent that offers its modes in both forms',
    { timeout: 45_000 },
    async (pickedIn) => {
      const localDir = tmp();
      writeCodexModeAgent(localDir, undefined, [], 'both');
      const manager = makeManager(tmp(), localDir);
      await manager.init();
      const { threadId } = await manager.createThread({
        agent: { source: 'custom', id: 'codex-acp' },
      });
      const ready = () => manager.getInfo(threadId)?.status === 'ready';
      await waitUntil(ready, 15_000, 'ready');
      manager.sendPrompt(threadId, 'hello');
      await waitUntil(ready, 15_000, 'the answer');
      if (pickedIn === 'the open chat')
        await manager.setConfigOption(threadId, 'mode', 'read-only');
      await manager.closeThread(threadId);
      if (pickedIn === 'the closed chat')
        await manager.setConfigOption(threadId, 'mode', 'read-only');
      const reopened = await manager.resumeThread(threadId);
      expect(codexModeRequests(localDir).at(-1)).toBe('read-only');
      expect(reopened.modes?.currentModeId).toBe('read-only');
      expect(reopened.configOptions?.[0]?.currentValue).toBe('read-only');
    },
  );

  test.for([
    { reopens: 'with its modes', current: 'agent', nowUsing: { nowUsing: 'agent' } },
    { reopens: 'without its modes', current: '', nowUsing: {} },
  ] as const)(
    'a chat reopened $reopens, a config option, says that its mode was refused and does not show it',
    { timeout: 45_000 },
    async ({ reopens, current, nowUsing }) => {
      const localDir = tmp();
      const contentDir = tmp();
      writeCodexModeAgent(localDir, undefined, [], 'a config option');
      const manager = makeManager(contentDir, localDir);
      await manager.init();
      const { threadId } = await manager.createThread({
        agent: { source: 'custom', id: 'codex-acp' },
      });
      const ready = () => manager.getInfo(threadId)?.status === 'ready';
      await waitUntil(ready, 15_000, 'ready');
      manager.sendPrompt(threadId, 'hello');
      await waitUntil(ready, 15_000, 'the answer');
      await manager.setConfigOption(threadId, 'mode', 'read-only');
      await manager.closeThread(threadId);

      writeCodexModeAgent(localDir, undefined, ['read-only'], 'a config option', reopens);
      const reopened = await manager.resumeThread(threadId);
      expect(reopened.configOptions?.[0]?.currentValue).toBe(current);
      expect(reopened.newChatSettingsStale).toEqual([
        { kind: 'mode', saved: 'read-only', ...nowUsing },
      ]);
      if (current === '') {
        await manager.closeThread(threadId);
        await manager.destroy();
        rmSync(codexModeRequestLog(localDir));
        writeCodexModeAgent(localDir, undefined, [], 'a config option');
        const restarted = makeManager(contentDir, localDir, { agentCli: brainCli });
        await restarted.init();
        const again = await restarted.resumeThread(threadId);
        expect(again.newChatSettingsStale).toBeUndefined();
        expect(codexModeRequests(localDir)).toEqual([]);
      }
    },
  );

  test('the missing-default-mode warning lists modes offered as config options', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeConfigModeAgent(localDir);
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        {
          id: 'codex-acp',
          name: 'Fake codex-acp',
          command: 'node',
          args: [join(localDir, 'config-mode-agent.mjs')],
        },
      ]),
    );
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const manager = makeManager(contentDir, localDir, {
      agentCli: brainCli,
      log: capturingLog(lines),
    });

    const info = await manager.createThread({ agent: { source: 'custom', id: 'codex-acp' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    expect(lines.find((l) => l.msg.includes('default mode not offered'))?.obj).toMatchObject({
      offered: ['default', 'bypass'],
    });

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('a Codex adapter that does not offer the default mode keeps its mode and logs what it offers', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeCodexModeAgent(localDir, ['read-only', 'agent']);
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const manager = makeManager(contentDir, localDir, {
      agentCli: brainCli,
      log: capturingLog(lines),
    });

    const info = await manager.createThread({ agent: { source: 'custom', id: 'codex-acp' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    expect(manager.getInfo(info.threadId)?.modes?.currentModeId).toBe('agent');
    expect(lines.find((l) => l.msg.includes('default mode not offered'))?.obj).toMatchObject({
      agentId: 'codex-acp',
      modeId: 'workspace-write',
      offered: ['read-only', 'agent'],
    });

    await manager.closeThread(info.threadId);
  }, 30_000);

  test.each([
    ['one the agent offers', 'read-only', ['read-only']],
    ['one the agent does not offer', 'full-auto', ['workspace-write']],
  ] as const)(
    'a Codex chat with the project command whose saved mode is %s sends one mode request',
    async (_, saved, requested) => {
      const localDir = tmp();
      writeCodexModeAgent(localDir);
      const manager = makeManager(tmp(), localDir, { agentCli: brainCli });

      const info = await manager.createThread({
        agent: { source: 'custom', id: 'codex-acp' },
        newChatSettings: { configOptions: {}, mode: saved },
      });
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

      expect(codexModeRequests(localDir)).toEqual(requested);
      expect(manager.getInfo(info.threadId)?.modes?.currentModeId).toBe(requested[0]);

      await manager.closeThread(info.threadId);
    },
    30_000,
  );

  test.each([
    ['session modes', {}],
    ['a config option', {}],
    ['a config option', { mode: 'read-only' }],
  ] as const)(
    'a Codex chat whose saved mode the agent offers as %s and then refuses starts in the default mode and says so (settings %j)',
    async (modesAs, configOptions) => {
      const localDir = tmp();
      writeCodexModeAgent(localDir, undefined, ['read-only'], modesAs);
      const manager = makeManager(tmp(), localDir, { agentCli: brainCli });

      const info = await manager.createThread({
        agent: { source: 'custom', id: 'codex-acp' },
        newChatSettings: { configOptions, mode: 'read-only' },
      });
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

      expect(codexModeRequests(localDir)).toEqual(['read-only', 'workspace-write']);
      expect(manager.getInfo(info.threadId)?.newChatSettingsStale).toEqual([
        { kind: 'mode', saved: 'read-only', nowUsing: 'workspace-write' },
      ]);

      await manager.closeThread(info.threadId);
    },
    30_000,
  );

  const wideModes = ['read-only', 'workspace-write', 'agent', 'full-access'];
  test.each<{
    goesTo: string;
    asked: readonly [...string[], string];
    host?: { agentCli: typeof brainCli };
    offered?: readonly string[];
    refused?: readonly string[];
    modesAs?: 'a config option';
  }>([
    {
      goesTo: 'the default mode',
      host: { agentCli: brainCli },
      asked: ['workspace-write'],
    },
    { goesTo: 'its opening mode', asked: ['agent'] },
    {
      goesTo: 'its opening mode, a config option,',
      modesAs: 'a config option',
      asked: ['agent'],
    },
    {
      goesTo: 'its opening mode, without the default,',
      host: { agentCli: brainCli },
      offered: ['read-only', 'agent', 'full-access'],
      asked: ['agent'],
    },
    {
      goesTo: 'its opening mode, the default refused,',
      host: { agentCli: brainCli },
      refused: ['read-only', 'workspace-write'],
      asked: ['workspace-write', 'agent'],
    },
  ])(
    'a chat that claims an agent prepared in a wider mode goes to $goesTo when the agent refuses the mode saved since',
    async ({ asked, host, offered = wideModes, refused = ['read-only'], modesAs }) => {
      const localDir = tmp();
      writeCodexModeAgent(localDir, offered, refused, modesAs);
      const lines: { obj: Record<string, unknown>; msg: string }[] = [];
      const manager = makeManager(tmp(), localDir, { ...host, log: capturingLog(lines) });
      const owner = {};
      const agent = { source: 'custom', id: 'codex-acp' } as const;
      manager.startOnIntent(
        { agent, newChatSettings: { configOptions: {}, mode: 'full-access' } },
        owner,
      );
      await waitUntil(
        () => lines.some((line) => line.msg === '[acp-threads] agent ready'),
        15_000,
        'the prepared agent',
      );

      const info = await manager.createThread(
        { agent, newChatSettings: { configOptions: {}, mode: 'read-only' } },
        owner,
      );

      expect(codexModeRequests(localDir)).toEqual(['full-access', 'read-only', ...asked]);
      expect(info.newChatSettingsStale).toEqual([
        { kind: 'mode', saved: 'read-only', nowUsing: asked.at(-1) },
      ]);

      await manager.closeThread(info.threadId);
    },
    30_000,
  );

  test.each<{
    when: string;
    asked: readonly string[];
    endsIn: string;
    host?: { agentCli: typeof brainCli };
    offered?: readonly string[];
    refused?: readonly string[];
    modesAs?: 'a config option';
    reopensAs?: 'a config option' | 'session modes' | 'both';
    openingMode?: string;
    saved?: string;
  }>([
    {
      when: 'keeps the saved mode it still offers',
      host: { agentCli: brainCli },
      asked: ['read-only'],
      endsIn: 'read-only',
    },
    {
      when: 'keeps the saved mode it still offers as a config option',
      host: { agentCli: brainCli },
      modesAs: 'a config option',
      asked: ['read-only'],
      endsIn: 'read-only',
    },
    {
      when: 'offers the saved mode as a config option now',
      host: { agentCli: brainCli },
      reopensAs: 'a config option',
      asked: ['read-only'],
      endsIn: 'read-only',
    },
    {
      when: 'already uses the saved setting as a session mode',
      host: { agentCli: brainCli },
      modesAs: 'a config option',
      reopensAs: 'session modes',
      openingMode: 'read-only',
      asked: [],
      endsIn: 'read-only',
    },
    {
      when: 'now offers the saved setting only as a session mode',
      host: { agentCli: brainCli },
      modesAs: 'a config option',
      reopensAs: 'session modes',
      asked: ['read-only'],
      endsIn: 'read-only',
    },
    {
      when: 'accepts only the setting for a mode offered both ways',
      host: { agentCli: brainCli },
      reopensAs: 'both',
      refused: ['read-only'],
      asked: ['read-only', 'read-only'],
      endsIn: 'read-only',
    },
    {
      when: 'no longer offers the saved mode',
      host: { agentCli: brainCli },
      offered: ['workspace-write', 'agent'],
      asked: ['workspace-write'],
      endsIn: 'workspace-write',
    },
    {
      when: 'refuses the saved mode',
      host: { agentCli: brainCli },
      refused: ['read-only'],
      asked: ['read-only', 'workspace-write'],
      endsIn: 'workspace-write',
    },
    {
      when: 'refuses the saved mode as a config option',
      host: { agentCli: brainCli },
      modesAs: 'a config option',
      refused: ['read-only'],
      asked: ['read-only', 'workspace-write'],
      endsIn: 'workspace-write',
    },
    {
      when: 'refuses the saved setting that is also the default',
      host: { agentCli: brainCli },
      modesAs: 'a config option',
      saved: 'workspace-write',
      refused: ['workspace-write'],
      asked: ['workspace-write'],
      endsIn: 'agent',
    },
    {
      when: 'no longer offers the saved mode, on a host without the default,',
      offered: ['workspace-write', 'agent'],
      asked: [],
      endsIn: 'agent',
    },
  ])(
    'a reopened Codex chat whose agent $when ends in $endsIn',
    async ({
      asked,
      endsIn,
      host,
      offered,
      refused,
      modesAs,
      reopensAs = modesAs,
      openingMode,
      saved = 'read-only',
    }) => {
      const localDir = tmp();
      writeCodexModeAgent(localDir, undefined, undefined, modesAs);
      const manager = makeManager(tmp(), localDir, host);
      await manager.init();
      const { threadId } = await manager.createThread({
        agent: { source: 'custom', id: 'codex-acp' },
        newChatSettings: { configOptions: {}, mode: saved },
      });
      await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 15_000, 'ready');
      manager.sendPrompt(threadId, 'read the plan');
      await waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 15_000, 'the turn');
      await manager.closeThread(threadId);
      rmSync(codexModeRequestLog(localDir));

      writeCodexModeAgent(localDir, offered, refused, reopensAs, undefined, openingMode);
      const { modes, configOptions, newChatSettingsStale } = await manager.resumeThread(threadId);

      expect(codexModeRequests(localDir)).toEqual(asked);
      expect(newChatSettingsStale).toEqual(
        endsIn === saved ? undefined : [{ kind: 'mode', saved, nowUsing: endsIn }],
      );
      expect(modes?.currentModeId ?? configOptions?.[0]?.currentValue).toBe(endsIn);
      await manager.closeThread(threadId);
    },
    30_000,
  );

  test.each([
    ['the project command', { agentCli: brainCli }, 'workspace-write'],
    ['no project command', {}, 'agent'],
  ] as const)(
    'a Codex chat with %s starts in the expected mode',
    async (_, extra, expected) => {
      const contentDir = tmp();
      const localDir = tmp();
      writeCodexModeAgent(localDir);
      const manager = makeManager(contentDir, localDir, extra);

      const info = await manager.createThread({ agent: { source: 'custom', id: 'codex-acp' } });
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

      expect(manager.getInfo(info.threadId)?.modes?.currentModeId).toBe(expected);

      await manager.closeThread(info.threadId);
    },
    30_000,
  );
});

describe('AcpThreadManager prompt queueing', () => {
  type Collected = Array<{ seq: number; event: ThreadEvent }>;
  const collect = (into: Collected) => (frame: ThreadServerFrame) => {
    if (frame.op === 'event') into.push({ seq: frame.seq, event: frame.event });
    if (frame.op === 'events') {
      for (const [i, event] of frame.events.entries()) {
        into.push({ seq: frame.fromSeq + i, event });
      }
    }
  };
  const agentText = (events: Collected): string =>
    events
      .map((e) => e.event)
      .filter((e) => e.kind === 'session_update')
      .map((e) => {
        const update = (e as { update?: { sessionUpdate?: string; content?: { text?: string } } })
          .update;
        return update?.sessionUpdate === 'agent_message_chunk' ? (update.content?.text ?? '') : '';
      })
      .join('');
  const userMessages = (events: Collected): string[] =>
    events
      .map((e) => e.event)
      .filter((e): e is Extract<ThreadEvent, { kind: 'user_message' }> => e.kind === 'user_message')
      .map((e) => e.content);
  const stopReasons = (events: Collected): string[] =>
    events
      .map((e) => e.event)
      .filter((e): e is Extract<ThreadEvent, { kind: 'turn_ended' }> => e.kind === 'turn_ended')
      .map((e) => e.stopReason);

  function writeGateAgent(localDir: string, releasePath: string): void {
    writeRequestingAgentEntry(
      localDir,
      'gate-agent',
      `
  const text = (msg.params.prompt ?? []).map((b) => b.text ?? '').join('');
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ran:' + text + ';' } });
  if (text.includes('WAIT')) {
    const fs = await import('node:fs');
    while (!fs.existsSync(${JSON.stringify(releasePath)})) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  finish();
`,
    );
  }

  function writeCancelHonoringGateAgent(localDir: string, releasePath: string): void {
    writeRequestingAgentEntry(
      localDir,
      'steer-agent',
      `
  const text = (msg.params.prompt ?? []).map((b) => b.text ?? '').join('');
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ran:' + text + ';' } });
  if (text.includes('WAIT')) {
    const fs = await import('node:fs');
    while (!fs.existsSync(${JSON.stringify(releasePath)})) {
      if (cancelled) {
        finishCancelled();
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  finish();
`,
    );
  }

  test('mid-turn prompts queue, edit/remove target entries by id, and drain FIFO', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeGateAgent(localDir, releasePath);
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');

    manager.sendPrompt(info.threadId, 'second draft');
    manager.sendPrompt(info.threadId, 'third');
    manager.sendPrompt(info.threadId, 'fourth');
    const queued = manager.getInfo(info.threadId)?.queue ?? [];
    expect(queued.map((m) => m.content)).toEqual(['second draft', 'third', 'fourth']);

    const head = queued[0];
    const middle = queued[1];
    if (head === undefined || middle === undefined) throw new Error('queue entries missing');
    manager.editQueued(info.threadId, head.id, 'second final');
    manager.removeQueued(info.threadId, middle.id);
    manager.editQueued(info.threadId, 'no-such-id', 'ignored');
    manager.removeQueued(info.threadId, 'no-such-id');
    expect((manager.getInfo(info.threadId)?.queue ?? []).map((m) => m.content)).toEqual([
      'second final',
      'fourth',
    ]);

    writeFileSync(releasePath, 'go');
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 3,
      20_000,
      `three turn ends; got ${JSON.stringify(events.map((e) => e.event.kind))}`,
    );
    expect(manager.getInfo(info.threadId)?.queue).toBeUndefined();
    expect(manager.getInfo(info.threadId)?.status).toBe('ready');

    const text = agentText(events);
    expect(text).toContain('ran:second final;');
    expect(text).toContain('ran:fourth;');
    expect(text).not.toContain('second draft');
    expect(text).not.toContain('ran:third;');
    expect(text.indexOf('ran:second final;')).toBeLessThan(text.indexOf('ran:fourth;'));

    expect(userMessages(events)).toEqual(['WAIT at the gate', 'second final', 'fourth']);

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('an edited queued message shows the edit, even when it was queued showing other words', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeGateAgent(localDir, releasePath);
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    manager.sendPrompt(info.threadId, 'the whole launch prompt', undefined, 'the words typed');
    const [queued] = manager.getInfo(info.threadId)?.queue ?? [];
    if (queued === undefined) throw new Error('queue entry missing');
    expect(queued).toMatchObject({
      content: 'the whole launch prompt',
      shownAs: 'the words typed',
    });

    expect(manager.editQueued(info.threadId, queued.id, 'my correction')).toBe(true);
    expect(manager.getInfo(info.threadId)?.queue?.[0]).not.toHaveProperty('shownAs');

    writeFileSync(releasePath, 'go');
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 2,
      20_000,
      `two turn ends; got ${JSON.stringify(events.map((e) => e.event.kind))}`,
    );
    expect(
      events.flatMap(({ event }) =>
        event.kind === 'user_message' ? [{ content: event.content, shownAs: event.shownAs }] : [],
      ),
    ).toEqual([
      { content: 'WAIT at the gate', shownAs: undefined },
      { content: 'my correction', shownAs: undefined },
    ]);
    expect(agentText(events)).toContain('ran:my correction;');

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('a held entry sits out the drain, then dispatches the moment it is released', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeGateAgent(localDir, releasePath);
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');

    manager.sendPrompt(info.threadId, 'being rewritten');
    manager.sendPrompt(info.threadId, 'ready to go');
    const head = (manager.getInfo(info.threadId)?.queue ?? [])[0];
    if (head === undefined) throw new Error('queue head missing');
    expect(manager.holdQueued(info.threadId, head.id, true)).toBe(true);
    expect(manager.holdQueued(info.threadId, 'no-such-id', true)).toBe(false);

    writeFileSync(releasePath, 'go');
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 2,
      20_000,
      `two turn ends; got ${JSON.stringify(events.map((e) => e.event.kind))}`,
    );
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      20_000,
      `back to ready; got ${manager.getInfo(info.threadId)?.status}`,
    );
    expect(userMessages(events)).toEqual(['WAIT at the gate', 'ready to go']);
    const parked = manager.getInfo(info.threadId)?.queue ?? [];
    expect(parked.map((m) => m.content)).toEqual(['being rewritten']);
    expect(parked[0]?.held).toBe(true);

    expect(manager.holdQueued(info.threadId, head.id, false)).toBe(true);
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 3,
      20_000,
      `three turn ends; got ${JSON.stringify(events.map((e) => e.event.kind))}`,
    );
    expect(userMessages(events)).toEqual(['WAIT at the gate', 'ready to go', 'being rewritten']);
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      20_000,
      'ready again',
    );
    expect(manager.getInfo(info.threadId)?.queue).toBeUndefined();

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('saving an edit on a held entry releases it and sends the new text', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeGateAgent(localDir, releasePath);
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    manager.sendPrompt(info.threadId, 'first draft');
    const entry = (manager.getInfo(info.threadId)?.queue ?? [])[0];
    if (entry === undefined) throw new Error('queue entry missing');
    manager.holdQueued(info.threadId, entry.id, true, 'edit');

    writeFileSync(releasePath, 'go');
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 1,
      20_000,
      'the gated turn ends',
    );
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 20_000, 'ready');
    expect(userMessages(events)).toEqual(['WAIT at the gate']);
    expect(manager.getInfo(info.threadId)?.queue?.length).toBe(1);

    expect(manager.editQueued(info.threadId, entry.id, 'sharper draft')).toBe(true);
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 2,
      20_000,
      `two turn ends; got ${JSON.stringify(events.map((e) => e.event.kind))}`,
    );
    expect(userMessages(events)).toEqual(['WAIT at the gate', 'sharper draft']);
    expect(agentText(events)).toContain('ran:sharper draft;');
    expect(agentText(events)).not.toContain('first draft');
    expect(manager.getInfo(info.threadId)?.queue).toBeUndefined();

    expect(manager.editQueued(info.threadId, entry.id, 'too late')).toBe(false);
    expect(manager.editQueued(info.threadId, 'no-such-id', 'ignored')).toBe(false);

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('Stop keeps the whole queue, held; the cap rejects the overflow prompt', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeGateAgent(localDir, releasePath);
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT for cancel');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');

    for (let i = 0; i < MAX_QUEUED_PROMPTS; i += 1) {
      manager.sendPrompt(info.threadId, `queued ${i}`);
    }
    expect(manager.getInfo(info.threadId)?.queue?.length).toBe(MAX_QUEUED_PROMPTS);
    expect(() => manager.sendPrompt(info.threadId, 'one too many')).toThrow(/already waiting/);

    const queuedTexts = Array.from({ length: MAX_QUEUED_PROMPTS }, (_, i) => ({
      content: `queued ${i}`,
      held: true,
    }));
    manager.cancel(info.threadId);
    expect(
      (manager.getInfo(info.threadId)?.queue ?? []).map(({ content, held }) => ({ content, held })),
    ).toEqual(queuedTexts);

    writeFileSync(releasePath, 'go');
    await waitUntil(() => !internals(manager).turnActive(info.threadId), 10_000, 'turn ended');
    expect(
      (manager.getInfo(info.threadId)?.queue ?? []).map(({ content, held }) => ({ content, held })),
    ).toEqual(queuedTexts);
    expect(userMessages(events)).toEqual(['WAIT for cancel']);

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('a terminal status drops the queue — a dead agent keeps no phantom entries', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeGateAgent(localDir, join(localDir, 'release-turn'));
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    manager.sendPrompt(info.threadId, 'never runs');
    expect(manager.getInfo(info.threadId)?.queue?.length).toBe(1);

    await manager.closeThread(info.threadId);
    expect(manager.getInfo(info.threadId)?.queue).toBeUndefined();
  }, 40_000);

  test('a running turn is saved as it goes, and closing its thread closes it in the archived log', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeGateAgent(localDir, join(localDir, 'release-turn'));
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    const savedLog = join(localDir, 'threads', `${info.threadId}.ndjson`);
    await waitUntil(
      () => existsSync(savedLog) && readFileSync(savedLog, 'utf8').includes('WAIT at the gate;'),
      5_000,
      'what the running turn said in its saved log',
    );

    await manager.closeThread(info.threadId);

    const archived: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(archived));
    expect(
      archived
        .map((e) => e.event)
        .filter((e) => e.kind === 'turn_started' || e.kind === 'turn_ended')
        .map((e) => (e.kind === 'turn_ended' ? `ended:${e.stopReason}` : 'started')),
    ).toEqual(['started', 'ended:cancelled']);
  }, 40_000);

  test('neither the queue nor a parked steer is persisted — a rehydrated thread comes back empty', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeGateAgent(localDir, join(localDir, 'release-turn'));
    const manager = makeManager(contentDir, localDir, { steerStallMs: 60_000 });
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    manager.sendPrompt(info.threadId, 'queued while busy');
    expect(manager.getInfo(info.threadId)?.queue?.length).toBe(1);
    manager.steerPrompt(info.threadId, 'steered while busy');
    expect(manager.getInfo(info.threadId)?.steer?.content).toBe('steered while busy');

    await manager.closeThread(info.threadId);

    const manager2 = makeManager(contentDir, localDir);
    await manager2.init();
    expect(manager2.getInfo(info.threadId)).toBeDefined();
    expect(manager2.getInfo(info.threadId)?.queue).toBeUndefined();
    expect(manager2.getInfo(info.threadId)?.steer).toBeUndefined();
  }, 40_000);

  test('the unwatched backstop cancels every turn left running unwatched, and the chat keeps why', async () => {
    const localDir = tmp();
    writeCancelHonoringGateAgent(localDir, join(localDir, 'release-turn'));
    const warn = vi.spyOn(log, 'warn');
    const manager = makeManager(tmp(), localDir, {
      unwatchedTurnCancelMs: 0,
      unwatchedTurnKillMs: 10 * 60 * 1000,
    });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'steer-agent' } });
    const { sweep, turnActive } = internals(manager);
    const watcher = (): void => {};
    await manager.subscribe(info.threadId, 0, watcher);
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.unsubscribe(info.threadId, watcher);
    const backstopCancels = (): number =>
      warn.mock.calls.filter(
        (call) => call[1] === '[acp-threads] cancelling turn running with zero subscribers',
      ).length;

    for (const [index, prompt] of ['WAIT first', 'WAIT second'].entries()) {
      manager.sendPrompt(info.threadId, prompt);
      await waitUntil(() => turnActive(info.threadId), 5_000, `${prompt} turn active`);
      sweep();
      sweep();
      expect(backstopCancels()).toBe(index + 1);
      await waitUntil(() => !turnActive(info.threadId), 10_000, `${prompt} turn cancelled`);
    }
    expect(manager.getInfo(info.threadId)?.status).toBe('ready');

    manager.sendPrompt(info.threadId, 'WAIT for the person');
    await waitUntil(() => turnActive(info.threadId), 5_000, 'the third turn active');
    manager.cancel(info.threadId);
    await waitUntil(() => !turnActive(info.threadId), 10_000, 'the third turn stopped');
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    expect(
      events.flatMap(({ event }) =>
        event.kind === 'turn_ended' ? [[event.stopReason, event.unwatchedMs]] : [],
      ),
    ).toEqual([
      ['cancelled', 0],
      ['cancelled', 0],
      ['cancelled', undefined],
    ]);
  }, 40_000);

  test('a steer stops the run, goes first, and lets the queue drain behind it', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeCancelHonoringGateAgent(localDir, releasePath);
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'steer-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    manager.sendPrompt(info.threadId, 'queued before the steer');

    manager.steerPrompt(info.threadId, 'do this instead');
    expect(manager.getInfo(info.threadId)?.steer?.content).toBe('do this instead');
    expect((manager.getInfo(info.threadId)?.queue ?? []).map((m) => m.content)).toEqual([
      'queued before the steer',
    ]);

    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 3,
      20_000,
      `three turn ends; got ${JSON.stringify(events.map((e) => e.event.kind))}`,
    );

    expect(stopReasons(events)[0]).toBe('cancelled');
    expect(userMessages(events)).toEqual([
      'WAIT at the gate',
      'do this instead',
      'queued before the steer',
    ]);
    const text = agentText(events);
    expect(text.indexOf('ran:do this instead;')).toBeLessThan(
      text.indexOf('ran:queued before the steer;'),
    );
    expect(manager.getInfo(info.threadId)?.steer).toBeUndefined();
    expect(manager.getInfo(info.threadId)?.queue).toBeUndefined();
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      10_000,
      'ready after the drain',
    );

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('an ignored cancel demotes the steer to the front of the queue', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeGateAgent(localDir, releasePath);
    const manager = makeManager(contentDir, localDir, { steerStallMs: 200 });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    manager.sendPrompt(info.threadId, 'queued first');

    manager.steerPrompt(info.threadId, 'could not interrupt');
    expect(manager.getInfo(info.threadId)?.steer?.content).toBe('could not interrupt');

    await waitUntil(
      () => manager.getInfo(info.threadId)?.steer === undefined,
      5_000,
      'steer demoted',
    );
    expect((manager.getInfo(info.threadId)?.queue ?? []).map((m) => m.content)).toEqual([
      'could not interrupt',
      'queued first',
    ]);

    writeFileSync(releasePath, 'go');
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 3,
      20_000,
      `three turn ends; got ${JSON.stringify(events.map((e) => e.event.kind))}`,
    );
    expect(userMessages(events)).toEqual([
      'WAIT at the gate',
      'could not interrupt',
      'queued first',
    ]);

    await manager.closeThread(info.threadId);
  }, 40_000);

  function writeCancelRejectingGateAgent(localDir: string, releasePath: string): void {
    writeRequestingAgentEntry(
      localDir,
      'rejecting-agent',
      `
  const text = (msg.params.prompt ?? []).map((b) => b.text ?? '').join('');
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ran:' + text + ';' } });
  if (text.includes('WAIT')) {
    const fs = await import('node:fs');
    while (!fs.existsSync(${JSON.stringify(releasePath)})) {
      await new Promise((r) => setTimeout(r, 20));
    }
    write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'prompt aborted' } });
    return;
  }
  finish();
`,
    );
  }

  test('a stall-demoted steer still drains when the agent answers the cancel by rejecting', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeCancelRejectingGateAgent(localDir, releasePath);
    const manager = makeManager(contentDir, localDir, { steerStallMs: 200 });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'rejecting-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');

    manager.steerPrompt(info.threadId, 'demoted correction');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.steer === undefined,
      5_000,
      'the steer to demote to the queue',
    );
    expect((manager.getInfo(info.threadId)?.queue ?? []).map((m) => m.content)).toEqual([
      'demoted correction',
    ]);

    writeFileSync(releasePath, 'go');
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 2,
      20_000,
      `two turn ends; got ${JSON.stringify(events.map((e) => e.event.kind))}`,
    );
    expect(userMessages(events)).toEqual(['WAIT at the gate', 'demoted correction']);
    expect(agentText(events)).toContain('ran:demoted correction;');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      10_000,
      'ready after the drain',
    );
    expect(manager.getInfo(info.threadId)?.queue).toBeUndefined();

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('Stop keeps a parked steer and the queue as held rows', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeGateAgent(localDir, releasePath);
    const manager = makeManager(contentDir, localDir, { steerStallMs: 60_000 });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT for cancel');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    manager.sendPrompt(info.threadId, 'queued behind');
    manager.steerPrompt(info.threadId, 'never mind, do this');
    expect(manager.getInfo(info.threadId)?.steer).toBeDefined();

    manager.cancel(info.threadId);
    expect(manager.getInfo(info.threadId)?.steer).toBeUndefined();
    expect(
      (manager.getInfo(info.threadId)?.queue ?? []).map(({ content, held }) => ({ content, held })),
    ).toEqual([
      { content: 'never mind, do this', held: true },
      { content: 'queued behind', held: true },
    ]);
    writeFileSync(releasePath, 'go');
    await waitUntil(() => !internals(manager).turnActive(info.threadId), 10_000, 'turn ended');
    expect(userMessages(events)).toEqual(['WAIT for cancel']);

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('a steer with no turn running is just a send', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeGateAgent(localDir, join(localDir, 'release-turn'));
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.steerPrompt(info.threadId, 'nothing to interrupt');
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 1,
      20_000,
      'turn ended',
    );
    expect(manager.getInfo(info.threadId)?.steer).toBeUndefined();
    expect(userMessages(events)).toEqual(['nothing to interrupt']);
    expect(stopReasons(events)).toEqual(['end_turn']);

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('Send now pulls a queued entry out of line and steers with it', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeCancelHonoringGateAgent(localDir, releasePath);
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'steer-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    manager.sendPrompt(info.threadId, 'patient one');
    manager.sendPrompt(info.threadId, 'jump the line');
    const target = (manager.getInfo(info.threadId)?.queue ?? [])[1];
    if (target === undefined) throw new Error('queue entry missing');

    expect(manager.sendQueuedNow(info.threadId, 'no-such-id')).toBe(false);
    expect(manager.sendQueuedNow(info.threadId, target.id)).toBe(true);
    expect(manager.getInfo(info.threadId)?.steer?.content).toBe('jump the line');
    expect((manager.getInfo(info.threadId)?.queue ?? []).map((m) => m.content)).toEqual([
      'patient one',
    ]);

    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 3,
      20_000,
      `three turn ends; got ${JSON.stringify(events.map((e) => e.event.kind))}`,
    );
    expect(stopReasons(events)[0]).toBe('cancelled');
    expect(userMessages(events)).toEqual(['WAIT at the gate', 'jump the line', 'patient one']);
    expect(manager.getInfo(info.threadId)?.steer).toBeUndefined();
    expect(manager.getInfo(info.threadId)?.queue).toBeUndefined();

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('Send now ahead of a parked steer keeps that steer first in line, not dropped', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeGateAgent(localDir, releasePath);
    const manager = makeManager(contentDir, localDir, { steerStallMs: 60_000 });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    manager.sendPrompt(info.threadId, 'queued first');
    manager.steerPrompt(info.threadId, 'could not interrupt');
    const queued = (manager.getInfo(info.threadId)?.queue ?? [])[0];
    if (queued === undefined) throw new Error('queue entry missing');

    expect(manager.sendQueuedNow(info.threadId, queued.id)).toBe(true);
    expect(manager.getInfo(info.threadId)?.steer?.content).toBe('queued first');
    expect((manager.getInfo(info.threadId)?.queue ?? []).map((m) => m.content)).toEqual([
      'could not interrupt',
    ]);

    writeFileSync(releasePath, 'go');
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 3,
      20_000,
      `three turn ends; got ${JSON.stringify(events.map((e) => e.event.kind))}`,
    );
    expect(userMessages(events)).toEqual([
      'WAIT at the gate',
      'queued first',
      'could not interrupt',
    ]);

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('Send now on a held entry with no run going just sends it', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeGateAgent(localDir, releasePath);
    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    manager.sendPrompt(info.threadId, 'parked');
    const entry = (manager.getInfo(info.threadId)?.queue ?? [])[0];
    if (entry === undefined) throw new Error('queue entry missing');
    manager.holdQueued(info.threadId, entry.id, true);

    writeFileSync(releasePath, 'go');
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 1,
      20_000,
      'the gated turn ends',
    );
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 20_000, 'ready');
    expect(manager.getInfo(info.threadId)?.queue?.length).toBe(1);

    expect(manager.sendQueuedNow(info.threadId, entry.id)).toBe(true);
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 2,
      20_000,
      'two turn ends',
    );
    expect(userMessages(events)).toEqual(['WAIT at the gate', 'parked']);
    expect(manager.getInfo(info.threadId)?.queue).toBeUndefined();
    expect(manager.getInfo(info.threadId)?.steer).toBeUndefined();

    await manager.closeThread(info.threadId);
  }, 40_000);

  function writeStutterAgent(localDir: string, releasePath: string): void {
    writeRequestingAgentEntry(
      localDir,
      'stutter-agent',
      `
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'one;' } });
  const fs = await import('node:fs');
  while (!fs.existsSync(${JSON.stringify(releasePath)})) {
    await new Promise((r) => setTimeout(r, 20));
  }
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'two;' } });
  await new Promise((r) => setTimeout(r, 900));
  finish();
`,
    );
  }

  test('a turn that goes silent is flagged as stalled, and the flag is never persisted', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeGateAgent(localDir, join(localDir, 'release-turn'));
    const warn = vi.spyOn(log, 'warn');
    const manager = makeManager(contentDir, localDir, { turnStallMs: 250 });
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.stalledSince !== undefined,
      5_000,
      'stall flagged',
    );
    const stalledSince = manager.getInfo(info.threadId)?.stalledSince ?? 0;
    expect(Date.now() - stalledSince).toBeGreaterThanOrEqual(250);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: info.threadId, silentMs: expect.any(Number) }),
      '[acp-threads] turn stalled: no agent activity',
    );

    await manager.closeThread(info.threadId);
    const manager2 = makeManager(contentDir, localDir);
    await manager2.init();
    expect(manager2.getInfo(info.threadId)).toBeDefined();
    expect(manager2.getInfo(info.threadId)?.stalledSince).toBeUndefined();
  }, 40_000);

  test('typing while the agent is quiet neither delays the notice nor restarts its count', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeGateAgent(localDir, join(localDir, 'release-turn'));
    const manager = makeManager(contentDir, localDir, { turnStallMs: 400 });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    await new Promise((resolve) => setTimeout(resolve, 150));
    const queuedAt = Date.now();
    manager.sendPrompt(info.threadId, 'queued while the agent is quiet');
    expect(manager.getInfo(info.threadId)?.lastActivityAt).toBeGreaterThanOrEqual(queuedAt);

    await waitUntil(
      () => manager.getInfo(info.threadId)?.stalledSince !== undefined,
      5_000,
      'stall flagged',
    );
    expect(manager.getInfo(info.threadId)?.stalledSince ?? Number.POSITIVE_INFINITY).toBeLessThan(
      queuedAt,
    );

    await manager.closeThread(info.threadId);
  }, 40_000);

  function writeReadingAgent(localDir: string, releasePath: string, readPath: string): void {
    writeRequestingAgentEntry(
      localDir,
      'reading-agent',
      `
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'one;' } });
  const fs = await import('node:fs');
  while (!fs.existsSync(${JSON.stringify(releasePath)})) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await request('fs/read_text_file', { sessionId: msg.params.sessionId, path: ${JSON.stringify(readPath)} });
  await new Promise((r) => setTimeout(r, 300));
  finish();
`,
    );
  }

  test('a client file read from a quiet agent counts as activity', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    const readPath = join(contentDir, 'note.md');
    writeFileSync(readPath, '# hello\n');
    writeReadingAgent(localDir, releasePath, readPath);
    const infoLog = vi.spyOn(log, 'info');
    const manager = makeManager(contentDir, localDir, { turnStallMs: 250 });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'reading-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'go');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.stalledSince !== undefined,
      5_000,
      'stall flagged',
    );
    writeFileSync(releasePath, 'go');
    await waitUntil(
      () => infoLog.mock.calls.some((call) => call[1] === '[acp-threads] turn resumed after stall'),
      5_000,
      'the file read cleared the stall',
    );
    expect(
      infoLog.mock.calls.some((call) => call[1] === '[acp-threads] turn resumed after stall'),
    ).toBe(true);
    expect(manager.getInfo(info.threadId)?.stalledSince).toBeUndefined();
    await waitUntil(() => !internals(manager).turnActive(info.threadId), 20_000, 'turn ended');

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('Stop retires the stall flag at once, even while the agent ignores the cancel', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeGateAgent(localDir, join(localDir, 'release-turn'));
    const manager = makeManager(contentDir, localDir, { turnStallMs: 250 });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gate-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'WAIT at the gate');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.stalledSince !== undefined,
      5_000,
      'stall flagged',
    );
    manager.cancel(info.threadId);
    expect(manager.getInfo(info.threadId)?.stalledSince).toBeUndefined();
    expect(internals(manager).turnActive(info.threadId)).toBe(true);

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('an agent that exits mid-turn stops the stall watch while its prompt is still open', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const exitPath = join(localDir, 'exit-now');
    const releasePath = join(localDir, 'release-holder');
    const holder = `const fs = require('node:fs'); setInterval(() => { if (fs.existsSync(${JSON.stringify(releasePath)}) || !fs.existsSync(${JSON.stringify(localDir)})) process.exit(0); }, 20); setTimeout(() => process.exit(0), 30000);`;
    writeRequestingAgentEntry(
      localDir,
      'exiting-agent',
      `
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'one;' } });
  const fs = await import('node:fs');
  const { spawn } = await import('node:child_process');
  while (!fs.existsSync(${JSON.stringify(exitPath)})) {
    await new Promise((r) => setTimeout(r, 20));
  }
  spawn(process.execPath, ['-e', ${JSON.stringify(holder)}], { stdio: ['ignore', 'inherit', 'ignore'] });
  process.exit(0);
`,
    );
    const warn = vi.spyOn(log, 'warn');
    const stallWarnings = (): number =>
      warn.mock.calls.filter((call) => call[1] === '[acp-threads] turn stalled: no agent activity')
        .length;
    const manager = makeManager(contentDir, localDir, { turnStallMs: 250 });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'exiting-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'go');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.stalledSince !== undefined,
      5_000,
      'the first stall',
    );
    expect(stallWarnings()).toBe(1);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    writeFileSync(exitPath, 'go');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'exited',
      10_000,
      'the agent to exit',
    );
    expect(internals(manager).turnActive(info.threadId)).toBe(true);
    expect(manager.getInfo(info.threadId)?.stalledSince).toBeUndefined();

    await vi.advanceTimersByTimeAsync(2 * 250);
    expect(manager.getInfo(info.threadId)?.stalledSince).toBeUndefined();
    expect(stallWarnings()).toBe(1);
    vi.useRealTimers();

    expect(() => manager.steerPrompt(info.threadId, 'are you there?')).toThrow(
      expect.objectContaining({ reason: 'no-session' }),
    );
    expect(manager.getInfo(info.threadId)?.steer).toBeUndefined();
    expect(() => manager.sendPrompt(info.threadId, 'hello?')).toThrow(
      expect.objectContaining({ reason: 'no-session' }),
    );
    expect(manager.getInfo(info.threadId)?.queue).toBeUndefined();
    expect(internals(manager).turnActive(info.threadId)).toBe(true);

    writeFileSync(releasePath, 'go');
    await manager.closeThread(info.threadId);
  }, 40_000);

  test('a turn waiting on your permission is not a stall', async () => {
    const localDir = tmp();
    writeExampleAgentEntry(localDir);
    const warn = vi.spyOn(log, 'warn');
    const manager = makeManager(tmp(), localDir, { turnStallMs: 200 });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'example' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'Improve my project please');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'awaiting_permission',
      20_000,
      'permission pending',
    );
    const stallWarnings = (): number =>
      warn.mock.calls.filter((call) => call[1] === '[acp-threads] turn stalled: no agent activity')
        .length;
    const before = stallWarnings();
    expect(manager.getInfo(info.threadId)?.stalledSince).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(manager.getInfo(info.threadId)?.stalledSince).toBeUndefined();
    expect(stallWarnings()).toBe(before);

    const request = events
      .map((e) => e.event)
      .find(
        (e): e is Extract<ThreadEvent, { kind: 'permission_request' }> =>
          e.kind === 'permission_request',
      );
    if (request === undefined) throw new Error('permission request missing');
    manager.respondPermission(info.threadId, request.requestId, { kind: 'cancelled' });
    expect(manager.getInfo(info.threadId)?.stalledSince).toBeUndefined();

    await manager.closeThread(info.threadId);
  }, 45_000);

  test('the stall clears the moment the agent speaks again, and the turn logs its lifecycle', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const releasePath = join(localDir, 'release-turn');
    writeStutterAgent(localDir, releasePath);
    const infoLog = vi.spyOn(log, 'info');
    const warn = vi.spyOn(log, 'warn');
    const manager = makeManager(contentDir, localDir, { turnStallMs: 250 });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'stutter-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'go');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.stalledSince !== undefined,
      5_000,
      'first stall',
    );
    writeFileSync(releasePath, 'go');
    await waitUntil(
      () => infoLog.mock.calls.some((call) => call[1] === '[acp-threads] turn resumed after stall'),
      5_000,
      'stall cleared on activity',
    );
    await waitUntil(
      () => events.filter((e) => e.event.kind === 'turn_ended').length === 1,
      20_000,
      'turn ended',
    );
    expect(manager.getInfo(info.threadId)?.stalledSince).toBeUndefined();
    expect(agentText(events)).toBe('one;two;');
    const messages = infoLog.mock.calls.map((call) => call[1]);
    expect(messages).toContain('[acp-threads] turn started');
    const ended = infoLog.mock.calls.find((call) => call[1] === '[acp-threads] turn ended');
    const endedFields = ended?.[0] as { durationMs?: number } | undefined;
    expect(endedFields).toMatchObject({ threadId: info.threadId, outcome: 'end_turn' });
    expect(endedFields?.durationMs).toBeGreaterThan(0);
    expect(
      warn.mock.calls.filter((call) => call[1] === '[acp-threads] turn stalled: no agent activity'),
    ).toHaveLength(2);

    await manager.closeThread(info.threadId);
  }, 40_000);
});

describe('agent work that resumes after its turn ended', () => {
  type Collected = Array<{ seq: number; event: ThreadEvent }>;
  const QUIET_MS = 30_000;
  const STALL_MS = 600_000;
  const collect = (into: Collected) => (frame: ThreadServerFrame) => {
    if (frame.op === 'event') into.push({ seq: frame.seq, event: frame.event });
    if (frame.op === 'events') {
      for (const [i, event] of frame.events.entries()) {
        into.push({ seq: frame.fromSeq + i, event });
      }
    }
  };
  const agentText = (events: Collected): string =>
    events
      .map((e) => e.event)
      .filter((e) => e.kind === 'session_update')
      .map((e) => {
        const update = (e as { update?: { sessionUpdate?: string; content?: { text?: string } } })
          .update;
        return update?.sessionUpdate === 'agent_message_chunk' ? (update.content?.text ?? '') : '';
      })
      .join('');
  const kinds = (events: Collected): string[] =>
    events
      .map((e) => e.event.kind)
      .filter((kind) => kind === 'turn_started' || kind === 'turn_ended');
  const stopReasons = (events: Collected): string[] =>
    events
      .map((e) => e.event)
      .filter((e): e is Extract<ThreadEvent, { kind: 'turn_ended' }> => e.kind === 'turn_ended')
      .map((e) => e.stopReason);
  const userMessages = (events: Collected): string[] =>
    events
      .map((e) => e.event)
      .filter((e): e is Extract<ThreadEvent, { kind: 'user_message' }> => e.kind === 'user_message')
      .map((e) => e.content);
  const savedInfo = (localDir: string, threadId: string): ThreadInfo =>
    (
      JSON.parse(readFileSync(join(localDir, 'threads', `${threadId}.meta.json`), 'utf8')) as {
        info: ThreadInfo;
      }
    ).info;

  function writeBackgroundAgent(localDir: string): void {
    const at = (name: string) => JSON.stringify(join(localDir, name));
    writeRequestingAgentEntry(
      localDir,
      'background-agent',
      `
  const text = (msg.params.prompt ?? []).map((b) => b.text ?? '').join('');
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ran:' + text + ';' } });
  if (text.includes('FAIL')) write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'prompt failed' } });
  else if (text.includes('LIMIT')) write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'max_tokens' } });
  else if (!text.includes('HOLD')) finish();
  if (!text.includes('BACKGROUND') && !text.includes('HOUSEKEEPING')) return;
  const fs = await import('node:fs');
  const reach = async (path) => {
    while (!fs.existsSync(path)) {
      if (cancelled) return false;
      await new Promise((r) => setTimeout(r, 20));
    }
    return true;
  };
  while (!fs.existsSync(${at('resume')})) await new Promise((r) => setTimeout(r, 20));
  if (text.includes('HOUSEKEEPING')) {
    notify({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'later', description: 'later' }] });
    return;
  }
  if (text.includes('PERMIT')) {
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'resumed;' } });
    await request('session/request_permission', {
      toolCall: { toolCallId: 'p-1', title: 'Upload', kind: 'execute', status: 'pending' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    fs.writeFileSync(${at('answered')}, 'yes');
    return;
  }
  notify({ sessionUpdate: 'tool_call', toolCallId: 'bg-1', title: 'Check the upload', kind: 'execute', status: 'in_progress' });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'resumed;' } });
  if (text.includes('EXIT')) {
    while (!fs.existsSync(${at('exit')})) await new Promise((r) => setTimeout(r, 20));
    process.exit(0);
  }
  if (!(await reach(${at('complete')}))) {
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'interrupted;' } });
    return;
  }
  notify({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-1', status: 'completed' });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done;' } });
`,
    );
  }

  async function resumedThread(extra?: Parameters<typeof makeManager>[2]) {
    const contentDir = tmp();
    const localDir = tmp();
    writeBackgroundAgent(localDir);
    const manager = makeManager(contentDir, localDir, {
      turnStallMs: STALL_MS,
      resumedTurnQuietMs: QUIET_MS,
      ...extra,
    });
    await manager.init();
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'background-agent' },
    });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const threadId = info.threadId;
    const status = () => manager.getInfo(threadId)?.status;
    const resume = async () => {
      writeFileSync(join(localDir, 'resume'), 'go');
      await waitUntil(() => agentText(events).includes('resumed;'), 10_000, 'resumed work');
    };
    return { manager, localDir, threadId, events, status, resume };
  }

  test('resumed work after the turn ended shows as running and is saved', async () => {
    const { manager, localDir, threadId, events, status, resume } = await resumedThread();
    manager.sendPrompt(threadId, 'BACKGROUND');
    await waitUntil(() => stopReasons(events).length === 1, 10_000, 'first turn ended');
    await waitUntil(() => status() === 'ready', 10_000, 'ready after the first turn');

    await resume();

    expect(kinds(events)).toEqual(['turn_started', 'turn_ended', 'turn_started']);
    expect(status()).toBe('running');
    expect(internals(manager).turnActive(threadId)).toBe(true);
    await internals(manager).persisted(threadId);
    const saved = savedInfo(localDir, threadId);
    expect(saved.status).toBe('running');
    const resumedAt = events.findLast((e) => e.event.kind === 'turn_started')?.seq ?? -1;
    expect(saved.lastSeq).toBeGreaterThanOrEqual(resumedAt);

    await manager.closeThread(threadId);
  }, 40_000);

  test('a message sent during resumed work queues and is sent once the work goes quiet', async () => {
    const { manager, localDir, threadId, events, status, resume } = await resumedThread();
    manager.sendPrompt(threadId, 'BACKGROUND');
    await waitUntil(
      () => status() === 'ready' && stopReasons(events).length === 1,
      10_000,
      'ready',
    );
    await resume();

    manager.sendPrompt(threadId, 'are you done?');
    expect(manager.getInfo(threadId)?.queue?.map((m) => m.content)).toEqual(['are you done?']);
    expect(userMessages(events)).toEqual(['BACKGROUND']);

    writeFileSync(join(localDir, 'complete'), 'go');
    await waitUntil(() => agentText(events).includes('done;'), 10_000, 'work completed');
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await waitUntil(() => stopReasons(events).length === 3, 10_000, 'queued prompt answered');
    await waitUntil(() => status() === 'ready', 10_000, 'ready again');

    expect(stopReasons(events)).toEqual(['end_turn', 'end_turn', 'end_turn']);
    expect(userMessages(events)).toEqual(['BACKGROUND', 'are you done?']);
    expect(agentText(events)).toContain('ran:are you done?;');
    await internals(manager).persisted(threadId);
    const saved = savedInfo(localDir, threadId);
    expect(saved.status).toBe('ready');
    expect(saved.lastSeq).toBe(manager.getInfo(threadId)?.lastSeq);

    await manager.closeThread(threadId);
  }, 40_000);

  test('an open tool call keeps resumed work running past the quiet window', async () => {
    const { manager, localDir, threadId, events, status, resume } = await resumedThread();
    manager.sendPrompt(threadId, 'BACKGROUND');
    await waitUntil(
      () => status() === 'ready' && stopReasons(events).length === 1,
      10_000,
      'ready',
    );
    await resume();

    await vi.advanceTimersByTimeAsync(QUIET_MS * 2);
    expect(status()).toBe('running');
    expect(stopReasons(events)).toEqual(['end_turn']);

    writeFileSync(join(localDir, 'complete'), 'go');
    await waitUntil(() => agentText(events).includes('done;'), 10_000, 'work completed');
    expect(status()).toBe('running');
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await waitUntil(() => stopReasons(events).length === 2, 10_000, 'resumed work ended');

    expect(stopReasons(events)).toEqual(['end_turn', 'end_turn']);
    expect(status()).toBe('ready');
    expect(internals(manager).turnActive(threadId)).toBe(false);

    await manager.closeThread(threadId);
  }, 40_000);

  test('resumed work whose tool call never closes ends once it stalls', async () => {
    const { manager, threadId, events, status, resume } = await resumedThread();
    manager.sendPrompt(threadId, 'BACKGROUND');
    await waitUntil(
      () => status() === 'ready' && stopReasons(events).length === 1,
      10_000,
      'ready',
    );
    await resume();

    await vi.advanceTimersByTimeAsync(STALL_MS);
    await waitUntil(() => stopReasons(events).length === 2, 10_000, 'stalled work ended');

    expect(status()).toBe('ready');
    expect(internals(manager).turnActive(threadId)).toBe(false);

    await manager.closeThread(threadId);
  }, 40_000);

  test('Stop interrupts resumed work with no prompt open and ends the turn itself', async () => {
    const { manager, threadId, events, status, resume } = await resumedThread();
    manager.sendPrompt(threadId, 'BACKGROUND');
    await waitUntil(
      () => status() === 'ready' && stopReasons(events).length === 1,
      10_000,
      'ready',
    );
    await resume();

    manager.cancel(threadId);
    await waitUntil(() => agentText(events).includes('interrupted;'), 10_000, 'agent interrupted');
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await waitUntil(() => stopReasons(events).length === 2, 10_000, 'stopped work ended');

    expect(stopReasons(events)).toEqual(['end_turn', 'cancelled']);
    expect(status()).toBe('ready');
    expect(internals(manager).turnActive(threadId)).toBe(false);

    await manager.closeThread(threadId);
  }, 40_000);

  test('an agent that exits during resumed work ends the turn without reopening the thread', async () => {
    const { manager, localDir, threadId, events, status, resume } = await resumedThread();
    manager.sendPrompt(threadId, 'BACKGROUND EXIT');
    await waitUntil(
      () => status() === 'ready' && stopReasons(events).length === 1,
      10_000,
      'ready',
    );
    await resume();

    writeFileSync(join(localDir, 'exit'), 'go');
    await waitUntil(() => status() === 'exited', 10_000, 'agent exited');
    await vi.advanceTimersByTimeAsync(QUIET_MS);

    expect(internals(manager).turnActive(threadId)).toBe(false);
    expect(status()).toBe('exited');

    await manager.closeThread(threadId);
  }, 40_000);

  test('an agent that exits after Stop during resumed work stays exited', async () => {
    const { manager, localDir, threadId, events, status, resume } = await resumedThread();
    manager.sendPrompt(threadId, 'BACKGROUND EXIT');
    await waitUntil(
      () => status() === 'ready' && stopReasons(events).length === 1,
      10_000,
      'ready',
    );
    await resume();

    manager.cancel(threadId);
    writeFileSync(join(localDir, 'exit'), 'go');
    await waitUntil(() => status() === 'exited', 10_000, 'agent exited');
    await vi.advanceTimersByTimeAsync(QUIET_MS);

    expect(status()).toBe('exited');
    expect(internals(manager).turnActive(threadId)).toBe(false);

    await manager.closeThread(threadId);
  }, 40_000);

  test('work an agent sends after its prompt failed does not hide the failure', async () => {
    const { manager, localDir, threadId, events, status } = await resumedThread();
    manager.sendPrompt(threadId, 'BACKGROUND FAIL');
    await waitUntil(() => stopReasons(events).length === 1, 10_000, 'failed turn ended');
    await waitUntil(() => status() !== 'running', 10_000, 'prompt failure shown');
    const failed = status();
    expect(failed).not.toBe('ready');

    writeFileSync(join(localDir, 'resume'), 'go');
    await waitUntil(() => agentText(events).includes('resumed;'), 10_000, 'late work');
    await vi.advanceTimersByTimeAsync(QUIET_MS);

    expect(kinds(events)).toEqual(['turn_started', 'turn_ended']);
    expect(status()).toBe(failed);

    await manager.closeThread(threadId);
  }, 40_000);

  test('resumed work that waited on a permission ends once it goes quiet after the answer', async () => {
    const { manager, localDir, threadId, events, status } = await resumedThread();
    manager.sendPrompt(threadId, 'BACKGROUND PERMIT');
    await waitUntil(
      () => status() === 'ready' && stopReasons(events).length === 1,
      10_000,
      'ready',
    );
    writeFileSync(join(localDir, 'resume'), 'go');
    await waitUntil(
      () => events.some((e) => e.event.kind === 'permission_request'),
      10_000,
      'permission asked',
    );
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    expect(status()).not.toBe('ready');

    const asked = events.find((e) => e.event.kind === 'permission_request')?.event;
    if (asked?.kind !== 'permission_request') throw new Error('unreachable');
    manager.respondPermission(threadId, asked.requestId, { kind: 'selected', optionId: 'allow' });
    await waitUntil(() => existsSync(join(localDir, 'answered')), 10_000, 'answer received');
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await waitUntil(() => stopReasons(events).length === 2, 10_000, 'resumed work ended');

    expect(status()).toBe('ready');
    expect(internals(manager).turnActive(threadId)).toBe(false);

    await manager.closeThread(threadId);
  }, 40_000);

  test('answering a permission during resumed work restarts the quiet window', async () => {
    const { manager, localDir, threadId, events, status } = await resumedThread();
    manager.sendPrompt(threadId, 'BACKGROUND PERMIT');
    await waitUntil(
      () => status() === 'ready' && stopReasons(events).length === 1,
      10_000,
      'ready',
    );
    writeFileSync(join(localDir, 'resume'), 'go');
    await waitUntil(
      () => events.some((e) => e.event.kind === 'permission_request'),
      10_000,
      'permission asked',
    );
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await vi.advanceTimersByTimeAsync(QUIET_MS - 5_000);

    const asked = events.find((e) => e.event.kind === 'permission_request')?.event;
    if (asked?.kind !== 'permission_request') throw new Error('unreachable');
    manager.respondPermission(threadId, asked.requestId, { kind: 'selected', optionId: 'allow' });
    await waitUntil(() => existsSync(join(localDir, 'answered')), 10_000, 'answer received');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(internals(manager).turnActive(threadId)).toBe(true);

    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await waitUntil(() => stopReasons(events).length === 2, 10_000, 'resumed work ended');
    expect(status()).toBe('ready');

    await manager.closeThread(threadId);
  }, 40_000);

  const steeredResumedThread = () =>
    resumedThread({
      agentCapabilities: (agentId) =>
        agentId === 'background-agent' ? { steering: 'concurrent-prompt' } : {},
    });

  test('a stop reason a steered prompt returns during resumed work is the one the turn records', async () => {
    const { manager, localDir, threadId, events, status, resume } = await steeredResumedThread();
    manager.sendPrompt(threadId, 'BACKGROUND');
    await waitUntil(
      () => status() === 'ready' && stopReasons(events).length === 1,
      10_000,
      'ready',
    );
    await resume();

    manager.steerPrompt(threadId, 'LIMIT');
    await waitUntil(() => agentText(events).includes('ran:LIMIT;'), 10_000, 'steer answered');
    await waitUntil(
      () => internals(manager).openTurnRequests(threadId) === 1,
      10_000,
      'steer settled',
    );
    writeFileSync(join(localDir, 'complete'), 'go');
    await waitUntil(() => agentText(events).includes('done;'), 10_000, 'work completed');
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await waitUntil(() => stopReasons(events).length === 2, 10_000, 'resumed work ended');

    expect(stopReasons(events)).toEqual(['end_turn', 'max_tokens']);

    await manager.closeThread(threadId);
  }, 40_000);

  test('a steered prompt left unanswered during resumed work is marked stalled', async () => {
    const { manager, threadId, events, status, resume } = await steeredResumedThread();
    manager.sendPrompt(threadId, 'BACKGROUND');
    await waitUntil(
      () => status() === 'ready' && stopReasons(events).length === 1,
      10_000,
      'ready',
    );
    await resume();

    manager.steerPrompt(threadId, 'HOLD');
    await waitUntil(() => agentText(events).includes('ran:HOLD;'), 10_000, 'steer received');
    expect(internals(manager).openTurnRequests(threadId)).toBe(2);
    await vi.advanceTimersByTimeAsync(STALL_MS);

    expect(internals(manager).turnActive(threadId)).toBe(true);
    expect(manager.getInfo(threadId)?.stalledSince).toBeDefined();

    await manager.closeThread(threadId);
  }, 40_000);

  test('housekeeping updates after the turn ended do not start a turn', async () => {
    const { manager, localDir, threadId, events, status } = await resumedThread();
    manager.sendPrompt(threadId, 'HOUSEKEEPING');
    await waitUntil(
      () => status() === 'ready' && stopReasons(events).length === 1,
      10_000,
      'ready',
    );

    writeFileSync(join(localDir, 'resume'), 'go');
    await waitUntil(
      () => manager.getInfo(threadId)?.availableCommands?.some((c) => c.name === 'later') === true,
      10_000,
      'commands updated',
    );

    expect(kinds(events)).toEqual(['turn_started', 'turn_ended']);
    expect(status()).toBe('ready');
    expect(internals(manager).turnActive(threadId)).toBe(false);

    await manager.closeThread(threadId);
  }, 40_000);
});

describe('agent edit claims', () => {
  type Collected = Array<{ seq: number; event: ThreadEvent }>;
  const collect = (into: Collected) => (frame: ThreadServerFrame) => {
    if (frame.op === 'event') into.push({ seq: frame.seq, event: frame.event });
    if (frame.op === 'events') {
      for (const [i, event] of frame.events.entries()) {
        into.push({ seq: frame.fromSeq + i, event });
      }
    }
  };
  const agentText = (events: Collected): string =>
    events
      .map((e) => e.event)
      .filter((e) => e.kind === 'session_update')
      .map((e) => {
        const update = (e as { update?: { sessionUpdate?: string; content?: { text?: string } } })
          .update;
        return update?.sessionUpdate === 'agent_message_chunk' ? (update.content?.text ?? '') : '';
      })
      .join('');

  test('edit claims follow the current content folder after a move', async () => {
    const { AgentFileClaims } = await import('./agent-file-claims.ts');
    const original = realpathSync(tmp());
    const moved = realpathSync(tmp());
    const localDir = tmp();
    const paths = [
      [join(original, 'first.md')],
      [join(original, 'previous.md'), join(moved, 'current.md')],
    ];
    writeRequestingAgentEntry(
      localDir,
      'edit-agent',
      `
  const turn = sessionParams.turn ?? 0;
  sessionParams.turn = turn + 1;
  const locations = ${JSON.stringify(paths)}[turn].map((path) => ({ path }));
  notify({ sessionUpdate: 'tool_call', toolCallId: String(turn), title: 'Edit', kind: 'edit', status: 'in_progress', locations });
  finish();
`,
    );
    let folder = original;
    const claims = new AgentFileClaims();
    const manager = makeManager(() => folder, localDir, {
      presenceOwner: 'person-1',
      agentFileClaims: claims,
    });
    const { threadId } = await manager.createThread({
      agent: { source: 'custom', id: 'edit-agent' },
    });
    const ready = () =>
      waitUntil(() => manager.getInfo(threadId)?.status === 'ready', 15_000, 'ready');
    await ready();
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    manager.sendPrompt(threadId, 'first edit');
    await ready();
    expect(claims.creditFor('first.md')).toBeDefined();
    folder = moved;
    manager.sendPrompt(threadId, 'second edit');
    await ready();
    expect(claims.creditFor('current.md')).toBeDefined();
    expect(claims.creditFor('previous.md')).toBeUndefined();
  }, 60_000);

  test('a file an edit tool call names is credited to the agent until shortly after the call completes', async () => {
    const { AgentFileClaims, AGENT_FILE_CLAIM_GRACE_MS } = await import('./agent-file-claims.ts');
    const contentDir = tmp();
    const localDir = tmp();
    const at = (name: string) => JSON.stringify(join(localDir, name));
    writeRequestingAgentEntry(
      localDir,
      'edit-agent',
      `
  const fs = await import('node:fs');
  notify({ sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'Read other.md', kind: 'read', status: 'completed', locations: [{ path: ${JSON.stringify(join(contentDir, 'other.md'))} }] });
  notify({ sessionUpdate: 'tool_call', toolCallId: 'edit-1', title: 'Edit', kind: 'edit', status: 'pending' });
  notify({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', locations: [{ path: ${JSON.stringify(join(contentDir, 'notes', 'note.md'))} }] });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'editing;' } });
  while (!fs.existsSync(${at('complete')})) await new Promise((r) => setTimeout(r, 20));
  notify({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', status: 'completed' });
  notify({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', content: [{ type: 'diff', path: ${JSON.stringify(join(contentDir, 'notes', 'note.md'))}, oldText: 'a', newText: 'b' }, { type: 'diff', path: ${JSON.stringify(join(contentDir, 'notes', 'late.md'))}, oldText: 'a', newText: 'b' }] });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'edited;' } });
  while (!fs.existsSync(${at('finish')})) await new Promise((r) => setTimeout(r, 20));
  finish();
`,
    );
    const claims = new AgentFileClaims();
    const manager = makeManager(contentDir, localDir, {
      presenceOwner: 'person-1',
      agentFileClaims: claims,
    });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'edit-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'edit the note');
    await waitUntil(() => agentText(events).includes('editing;'), 10_000, 'edit reported');

    const credit = claims.creditFor('notes/note.md');
    expect(credit?.writer).toMatchObject({
      principalId: 'person-1',
      connectionType: 'desktop_acp_mcp',
      sessionId: info.threadId,
      sessionName: 'edit-agent',
    });
    expect(credit?.session).toBe(toBroadcasterKey(threadAgentSessionId(info.threadId)));
    expect(claims.creditFor('other.md')).toBeUndefined();

    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    writeFileSync(join(localDir, 'complete'), 'go');
    await waitUntil(() => agentText(events).includes('edited;'), 10_000, 'edit completed');
    expect(claims.creditFor('notes/note.md')).toEqual(credit);
    expect(claims.creditFor('notes/late.md')).toEqual(credit);
    vi.setSystemTime(Date.now() + AGENT_FILE_CLAIM_GRACE_MS + 1);
    expect(claims.creditFor('notes/note.md')).toBeUndefined();
    expect(claims.creditFor('notes/late.md')).toBeUndefined();

    writeFileSync(join(localDir, 'finish'), 'go');
    await manager.closeThread(info.threadId);
  }, 40_000);
  test('an edit an agent reports with no turn open is credited only briefly', async () => {
    const { AgentFileClaims, AGENT_FILE_CLAIM_GRACE_MS } = await import('./agent-file-claims.ts');
    const contentDir = tmp();
    const localDir = tmp();
    const at = (name: string) => JSON.stringify(join(localDir, name));
    writeRequestingAgentEntry(
      localDir,
      'late-edit-agent',
      `
  const fs = await import('node:fs');
  write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'prompt failed' } });
  while (!fs.existsSync(${at('resume')})) await new Promise((r) => setTimeout(r, 20));
  notify({ sessionUpdate: 'tool_call', toolCallId: 'late-1', title: 'Edit', kind: 'edit', status: 'in_progress', locations: [{ path: ${JSON.stringify(join(contentDir, 'late.md'))} }] });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late;' } });
`,
    );
    const claims = new AgentFileClaims();
    const manager = makeManager(contentDir, localDir, {
      presenceOwner: 'person-1',
      agentFileClaims: claims,
    });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'late-edit-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'edit late');
    await waitUntil(
      () => events.some((e) => e.event.kind === 'turn_ended'),
      10_000,
      'failed turn ended',
    );
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status !== 'running',
      10_000,
      'prompt failure shown',
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    writeFileSync(join(localDir, 'resume'), 'go');
    await waitUntil(() => agentText(events).includes('late;'), 10_000, 'late edit reported');
    expect(internals(manager).turnActive(info.threadId)).toBe(false);
    expect(claims.creditFor('late.md')).toBeDefined();
    vi.setSystemTime(Date.now() + AGENT_FILE_CLAIM_GRACE_MS + 1);
    expect(claims.creditFor('late.md')).toBeUndefined();

    await manager.closeThread(info.threadId);
  }, 40_000);
});

describe.skipIf(process.platform === 'win32')('login-shell PATH fallback', () => {
  test('launches a command only the login shell can resolve', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const shimDir = tmp();
    const command = `ok-login-shell-agent-${process.pid}`;
    const agentPath = EXAMPLE_AGENT.replaceAll("'", "'\\''");
    writeFileSync(join(shimDir, command), `#!/bin/sh\nexec node '${agentPath}' "$@"\n`, {
      mode: 0o755,
    });
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([{ id: 'shell-agent', name: 'Shell Agent', command }]),
    );

    const manager = makeManager(contentDir, localDir, {
      resolveLoginShellPath: async () => shimDir,
    });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'shell-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    expect(manager.getInfo(info.threadId)?.status).toBe('ready');
  }, 30_000);

  test('a command missing from the login shell too still fails with the install hint', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        { id: 'absent-agent', name: 'Absent Agent', command: `ok-absent-${process.pid}` },
      ]),
    );

    const manager = makeManager(contentDir, localDir, {
      resolveLoginShellPath: async () => tmp(),
    });
    const seen: ThreadEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'absent-agent' } });
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') seen.push(frame.event);
      if (frame.op === 'events') seen.push(...frame.events);
    });
    const errorEvent = (): Extract<ThreadEvent, { kind: 'status' }> | undefined =>
      seen.find(
        (e): e is Extract<ThreadEvent, { kind: 'status' }> =>
          e.kind === 'status' && e.status === 'error',
      );
    await waitUntil(() => errorEvent() !== undefined, 10_000, 'error status');
    expect(errorEvent()?.detail).toContain('was not found');
  }, 20_000);
});

function writePathEchoAgentEntry(localDir: string, id: string): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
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
    if (msg.method === 'initialize') {
      write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === 'session/new') {
      write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'path-echo-session' } });
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'path-echo-session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: process.env.PATH ?? '' },
          },
        },
      });
    } else if (msg.id !== undefined) {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath] }]),
  );
}

describe.skipIf(process.platform === 'win32')('login-shell PATH on a launchable command', () => {
  test('a launch that preflights still carries the login-shell PATH', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const shimDir = tmp();
    writePathEchoAgentEntry(localDir, 'path-echo');

    const manager = makeManager(contentDir, localDir, {
      resolveLoginShellPath: async () => shimDir,
    });
    const seen: ThreadEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'path-echo' } });
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') seen.push(frame.event);
      if (frame.op === 'events') seen.push(...frame.events);
    });
    const reportedPath = (): string | undefined => {
      for (const event of seen) {
        if (event.kind !== 'session_update') continue;
        const update = event.update as {
          sessionUpdate?: string;
          content?: { type?: string; text?: string };
        };
        if (update.sessionUpdate !== 'agent_message_chunk') continue;
        if (update.content?.type === 'text') return update.content.text;
      }
      return undefined;
    };
    await waitUntil(() => reportedPath() !== undefined, 15_000, "the agent's PATH");
    expect(manager.getInfo(info.threadId)?.status).toBe('ready');
    expect(reportedPath()).toContain(shimDir);
  }, 30_000);
});

function writeMarkerGatedAgentEntry(localDir: string, id: string, markerPath: string): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
import { existsSync } from 'node:fs';
const MARKER = ${JSON.stringify(markerPath)};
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
    if (msg.method === 'initialize') {
      write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === 'session/new') {
      if (existsSync(MARKER)) {
        write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'marker-session' } });
      } else {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32603, message: 'harness not installed' },
        });
      }
    } else if (msg.method === 'session/prompt') {
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    } else if (msg.id !== undefined) {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath] }]),
  );
}

describe('AcpThreadManager retry', () => {
  test('retry settles an outstanding permission from a failed prompt in replayed history', async () => {
    const localDir = tmp();
    writeRequestingAgentEntry(
      localDir,
      'permission-failure',
      `
      void request('session/request_permission', {
        toolCall: { toolCallId: 'pending-edit', title: 'Edit a file', kind: 'edit' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'prompt failed' } });
    `,
    );
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'permission-failure' },
    });
    const events: ThreadEvent[] = [];
    await manager.subscribe(info.threadId, 0, (frame) => {
      if (frame.op === 'event') events.push(frame.event);
      if (frame.op === 'events') events.push(...frame.events);
    });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'edit');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'error',
      5000,
      'prompt failure',
    );
    await waitUntil(
      () => events.some((event) => event.kind === 'permission_request'),
      5000,
      'permission event delivery',
    );
    expect(events.some((event) => event.kind === 'permission_request')).toBe(true);
    writeRequestingAgentEntry(localDir, 'permission-failure', 'finish();');
    expect((await manager.retryThread(info.threadId)).status).toBe('ready');
    const replay: ThreadEvent[] = [];
    await manager.subscribe(info.threadId, 0, (frame) => {
      if (frame.op === 'event') replay.push(frame.event);
      if (frame.op === 'events') replay.push(...frame.events);
    });
    expect(replay.some((event) => event.kind === 'permission_resolved')).toBe(true);
    expect(internals(manager).pendingPermissionCount(info.threadId)).toBe(0);
  }, 30_000);

  test('a failed start retries in place once the cause is fixed, and its first message goes only when the person sends it', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const marker = join(tmp(), 'installed');
    writeMarkerGatedAgentEntry(localDir, 'gated', marker);

    const manager = makeManager(contentDir, localDir);
    const seen: ThreadEvent[] = [];
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'gated' },
      prompt: 'Summarize the notes',
    });
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') seen.push(frame.event);
      if (frame.op === 'events') seen.push(...frame.events);
    });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'error',
      15_000,
      'the first start to fail',
    );

    await expect(manager.retryThread(info.threadId)).rejects.toThrow(/harness not installed/);
    expect(manager.getInfo(info.threadId)?.status).toBe('error');

    writeFileSync(marker, '');
    const retried = await manager.retryThread(info.threadId);
    expect(retried.status).toBe('ready');
    expect(manager.getInfo(info.threadId)?.status).toBe('ready');
    expect(internals(manager).turnActive(info.threadId)).toBe(false);

    manager.sendPrompt(info.threadId, 'Summarize the notes');
    await waitUntil(
      () => seen.some((e) => e.kind === 'turn_ended'),
      15_000,
      'the first turn to finish',
    );
    expect(
      seen.flatMap((event) =>
        event.kind === 'user_message' ? [[event.content, event.beforeReady ?? false]] : [],
      ),
    ).toEqual([
      ['Summarize the notes', true],
      ['Summarize the notes', false],
    ]);
    expect(seen.filter((event) => event.kind === 'turn_started')).toHaveLength(1);
    expect(manager.getInfo(info.threadId)?.status).toBe('ready');
  }, 60_000);

  test('retrying a thread parked on sign-in replaces the agent it kept alive', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const marker = join(tmp(), 'signed-in-elsewhere');
    writeSilentAuthAgentEntry(localDir, 'silent-auth-retry', marker);

    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'silent-auth-retry' },
    });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'auth_required',
      15_000,
      'the sign-in prompt',
    );

    const original = internals(manager).child(info.threadId);
    expect(original?.pid).toBeGreaterThan(0);

    writeFileSync(marker, '');
    const retried = await manager.retryThread(info.threadId);
    expect(retried.status).toBe('ready');
    expect(internals(manager).child(info.threadId)).not.toBe(original);
    await waitUntil(
      () => original?.exitCode !== null || original?.signalCode !== null,
      10_000,
      'the original agent process to die',
    );

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('retries a thread that opened a session before the agent demanded sign-in', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const marker = join(tmp(), 'prompt-auth-cleared');
    writeSessionThenPromptAuthAgentEntry(localDir, 'session-then-auth', marker);

    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'session-then-auth' },
    });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    expect(internals(manager).sessionId(info.threadId)).toBe('session-before-auth');

    manager.sendPrompt(info.threadId, 'anything');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'auth_required',
      15_000,
      'the prompt to park on sign-in',
    );
    expect(internals(manager).sessionId(info.threadId)).toBe('session-before-auth');

    writeFileSync(marker, '');
    const retried = await manager.retryThread(info.threadId);
    expect(retried.status).toBe('ready');

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('a message sent again after sign-in is recorded as a resend of the message it names, and only when it is that message', async () => {
    const localDir = tmp();
    const marker = join(tmp(), 'prompt-auth-cleared');
    writeSessionThenPromptAuthAgentEntry(localDir, 'session-then-auth', marker);
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'session-then-auth' },
    });
    const events: ThreadEvent[] = [];
    await manager.subscribe(info.threadId, 0, (frame) => {
      if (frame.op === 'event') events.push(frame.event);
      else if (frame.op === 'events') events.push(...frame.events);
    });
    const status = () => manager.getInfo(info.threadId)?.status;
    const userMessages = () =>
      events.flatMap((event, seq) => (event.kind === 'user_message' ? [{ seq, event }] : []));
    const answered = async (count: number, what: string): Promise<void> => {
      await waitUntil(
        () =>
          userMessages().length === count &&
          events.filter((event) => event.kind === 'turn_ended').length === count &&
          status() === 'ready',
        15_000,
        what,
      );
    };
    await waitUntil(() => status() === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'Help me migrate.');
    await waitUntil(() => status() === 'auth_required', 15_000, 'the prompt to park on sign-in');
    writeFileSync(marker, '');
    expect((await manager.retryThread(info.threadId)).status).toBe('ready');
    const [original] = userMessages();
    const stranded = original?.seq ?? -1;
    expect(original?.event).toMatchObject({ content: 'Help me migrate.' });

    manager.sendPrompt(info.threadId, 'Help me migrate.', undefined, undefined, stranded);
    await answered(2, 'the resend to be answered');
    manager.sendPrompt(info.threadId, 'Help me move.', undefined, undefined, stranded);
    await answered(3, 'a message in other words to be answered');
    manager.sendPrompt(info.threadId, 'Help me migrate.', undefined, undefined, stranded - 1);
    await answered(4, 'a message naming an event that is not a message to be answered');
    manager.sendPrompt(info.threadId, 'Help me migrate.');
    await answered(5, 'a message in the same words naming nothing to be answered');

    const [, resent, otherWords, namesANonMessage, namesNothing] = userMessages();
    expect(events[stranded - 1]?.kind).not.toBe('user_message');
    expect(resent?.event).toMatchObject({ content: 'Help me migrate.', resendOfSeq: stranded });
    expect(otherWords?.event).toMatchObject({ content: 'Help me move.' });
    expect(otherWords?.event).not.toHaveProperty('resendOfSeq');
    expect(namesANonMessage?.event).toMatchObject({ content: 'Help me migrate.' });
    expect(namesANonMessage?.event).not.toHaveProperty('resendOfSeq');
    expect(namesNothing?.event).toMatchObject({ content: 'Help me migrate.' });
    expect(namesNothing?.event).not.toHaveProperty('resendOfSeq');

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('refuses a thread that started fine', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeExampleAgentEntry(localDir);

    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'example' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    await expect(manager.retryThread(info.threadId)).rejects.toThrow(/did not fail to start/);
  }, 40_000);

  test('refuses an archived thread — that one resumes, it does not retry', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeMarkerGatedAgentEntry(localDir, 'gated-archive', join(tmp(), 'never-written'));

    const manager = makeManager(contentDir, localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gated-archive' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'error',
      15_000,
      'the start to fail',
    );
    await manager.closeThread(info.threadId);
    expect(manager.getInfo(info.threadId)?.archived).toBe(true);
    await expect(manager.retryThread(info.threadId)).rejects.toThrow(/archived/);
  }, 40_000);

  test('a retry closed before its agent spawns keeps a session a restarted server resumes', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'codex-acp', { FAKE_CAPS: 'resume', FAIL_PROMPT: '1' });
    const release = Promise.withResolvers<string | null>();
    const entered = Promise.withResolvers<void>();
    let hold = false;
    const manager = makeManager(contentDir, localDir, {
      resolveLoginShellPath: async () => {
        if (!hold) return null;
        entered.resolve();
        return release.promise;
      },
    });
    await manager.init();
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'codex-acp' },
    });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'fail this prompt');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'error',
      5000,
      'prompt failure',
    );

    hold = true;
    const retried = manager.retryThread(info.threadId).catch((error: unknown) => error);
    await entered.promise;
    await manager.closeThread(info.threadId);
    expect(manager.getInfo(info.threadId)?.archived).toBe(true);
    hold = false;
    release.resolve(null);

    expect(await retried).toMatchObject({
      code: 'not-ready',
      message: 'thread closed during retry',
    });
    await internals(manager).persisted(info.threadId);
    await manager.destroy();

    const restarted = makeManager(contentDir, localDir);
    await restarted.init();
    expect(restarted.getInfo(info.threadId)?.resumable).toBe(true);
    const resumed = await restarted.resumeThread(info.threadId);
    expect(resumed.status).toBe('ready');
    await restarted.destroy();
  }, 40_000);

  test('a chat already archived while its close finishes can be deleted', async () => {
    const localDir = tmp();
    writeStreamerAgentEntry(localDir, 'streamer');
    const ending = Promise.withResolvers<void>();
    const finishing = Promise.withResolvers<void>();
    let sessionEnds = 0;
    const manager = makeManager(tmp(), localDir, {
      onSessionEnd: async () => {
        sessionEnds += 1;
        if (sessionEnds > 1) return;
        ending.resolve();
        await finishing.promise;
      },
    });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'streamer' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'hello');
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'turn');

    const closing = manager.closeThread(info.threadId);
    await ending.promise;
    expect(manager.getInfo(info.threadId)?.archived).toBe(true);
    await manager.deleteThread(info.threadId);
    finishing.resolve();
    await closing;

    expect(manager.getInfo(info.threadId)).toBeUndefined();
    expect(manager.listThreads()).toEqual([]);
  }, 40_000);

  test('a message sent while a retry starts the agent over is refused as a retry, not as a resume', async () => {
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'codex-acp', { FAKE_CAPS: 'resume', FAIL_PROMPT: '1' });
    const release = Promise.withResolvers<string | null>();
    const entered = Promise.withResolvers<void>();
    let hold = false;
    const manager = makeManager(tmp(), localDir, {
      resolveLoginShellPath: async () => {
        if (!hold) return null;
        entered.resolve();
        return release.promise;
      },
    });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'codex-acp' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'fail this prompt');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'error',
      5000,
      'prompt failure',
    );

    hold = true;
    const retried = manager.retryThread(info.threadId).catch((error: unknown) => error);
    await entered.promise;
    let refusal: unknown;
    try {
      manager.sendPrompt(info.threadId, 'are you back?');
    } catch (error) {
      refusal = error;
    }
    hold = false;
    release.resolve(null);
    await retried;

    expect(refusal).toMatchObject({
      code: 'not-ready',
      reason: 'retrying',
      message: 'the thread is starting over — wait for the retry',
    });
  }, 40_000);

  test('a retry still before its agent spawns when the server shuts down keeps a session the next server resumes', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'codex-acp', { FAKE_CAPS: 'resume', FAIL_PROMPT: '1' });
    const release = Promise.withResolvers<string | null>();
    const entered = Promise.withResolvers<void>();
    let hold = false;
    const manager = makeManager(contentDir, localDir, {
      resolveLoginShellPath: async () => {
        if (!hold) return null;
        entered.resolve();
        return release.promise;
      },
    });
    await manager.init();
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'codex-acp' },
    });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'fail this prompt');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'error',
      5000,
      'prompt failure',
    );

    hold = true;
    const retried = manager.retryThread(info.threadId).catch((error: unknown) => error);
    await entered.promise;
    await manager.destroy();

    const restarted = makeManager(contentDir, localDir);
    try {
      await restarted.init();
      expect(restarted.getInfo(info.threadId)?.resumable).toBe(true);
      const resumed = await restarted.resumeThread(info.threadId);
      expect(resumed.status).toBe('ready');
    } finally {
      await restarted.destroy();
      hold = false;
      release.resolve(null);
      await retried;
      await internals(manager).persisted(info.threadId);
    }
  }, 40_000);

  test('a failed retry on an open thread keeps the session a restarted server resumes', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'codex-acp', { FAKE_CAPS: 'resume', FAIL_PROMPT: '1' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'codex-acp' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'fail this prompt');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'error',
      5000,
      'prompt failure',
    );
    expect(internals(manager).sessionId(info.threadId)).not.toBeNull();

    writeMarkerGatedAgentEntry(localDir, 'codex-acp', join(tmp(), 'never-written'));
    await expect(manager.retryThread(info.threadId)).rejects.toThrow(/harness not installed/);
    await internals(manager).persisted(info.threadId);
    const metaPath = join(localDir, 'threads', `${info.threadId}.meta.json`);
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { sessionId: string | null };
    expect(meta.sessionId).toBe('sess-fixed');

    await manager.closeThread(info.threadId);
    await internals(manager).persisted(info.threadId);
    await manager.destroy();

    const restarted = makeManager(contentDir, localDir);
    try {
      await restarted.init();
      expect(restarted.getInfo(info.threadId)?.resumable).toBe(true);
    } finally {
      await restarted.destroy();
    }
  }, 40_000);
});

function writeSessionFailingAgentEntry(
  localDir: string,
  id: string,
  error: { code: number; message: string; data: unknown },
  stderrNoise?: string,
): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
${stderrNoise === undefined ? '' : `process.stderr.write(${JSON.stringify(`${stderrNoise}\n`)});`}
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const ERROR = ${JSON.stringify(error)};
const AUTH_METHODS = [{ id: 'test_login', name: 'Test Login', description: 'Sign in via test' }];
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
    if (msg.method === 'initialize') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: {}, authMethods: AUTH_METHODS },
      });
    } else if (msg.method === 'session/new') {
      write({ jsonrpc: '2.0', id: msg.id, error: ERROR });
    } else if (msg.id !== undefined) {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath] }]),
  );
}

function writeAuthenticatingAgentEntry(
  localDir: string,
  id: string,
  promptJournal?: string,
  afterSignIn: 'opens-a-session' | 'rejects-the-session' = 'opens-a-session',
): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
const { appendFileSync } = process.getBuiltinModule('node:fs');
const PROMPT_JOURNAL = ${JSON.stringify(promptJournal ?? null)};
const REJECTS_THE_SESSION = ${JSON.stringify(afterSignIn === 'rejects-the-session')};
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const AUTH_METHODS = [
  { id: 'test_login', name: 'Test Login', description: 'Sign in via test' },
  { id: 'test_env', name: 'Env Login', type: 'env_var', vars: [{ name: 'TEST_KEY' }] },
];
let signedIn = false;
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
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (error) => write({ jsonrpc: '2.0', id: msg.id, error });
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: AUTH_METHODS });
    } else if (msg.method === 'authenticate') {
      if (msg.params && msg.params.methodId === 'test_login') {
        signedIn = true;
        reply({});
      } else {
        fail({ code: -32602, message: 'unknown auth method', data: { detail: 'auth' } });
      }
    } else if (msg.method === 'session/new') {
      if (!signedIn) fail({ code: -32000, message: 'Authentication required', data: { detail: 'x' } });
      else if (REJECTS_THE_SESSION) fail({ code: -32603, message: 'workspace is not usable' });
      else reply({ sessionId: 'sess-auth' });
    } else if (msg.method === 'session/prompt') {
      if (PROMPT_JOURNAL !== null) {
        const text = msg.params.prompt.map((block) => block.text ?? '').join('');
        appendFileSync(PROMPT_JOURNAL, JSON.stringify(text.slice(text.lastIndexOf('\\n') + 1)) + '\\n');
      }
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-auth',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'pid ' + process.pid },
          },
        },
      });
      reply({ stopReason: 'end_turn' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath] }]),
  );
}

function writeMidTurnAuthExpiringAgentEntry(localDir: string, id: string): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const AUTH_METHODS = [
  { id: 'reauth_login', name: 'Reauth Login', description: 'Sign back in' },
];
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
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (error) => write({ jsonrpc: '2.0', id: msg.id, error });
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: AUTH_METHODS });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 'sess-live' });
    } else if (msg.method === 'session/prompt') {
      fail({
        code: -32000,
        message: 'Failed to authenticate: OAuth session expired',
        data: { detail: 'oauth token expired mid-turn' },
      });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: 'Reauth-Needed Agent', command: 'node', args: [agentPath] }]),
  );
}

function writeGatedReauthAgentEntry(
  localDir: string,
  id: string,
  files: { journal: string; failFirst: string; signIn: string },
  afterSignIn: 'opens-a-session' | 'needs-a-relaunch' = 'opens-a-session',
): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const SIGNED_IN = ${JSON.stringify(`${files.signIn}.done`)};
const RELAUNCH_AFTER_SIGN_IN = ${JSON.stringify(afterSignIn === 'needs-a-relaunch')};
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const note = (line) => appendFileSync(${JSON.stringify(files.journal)}, line + '\\n');
const until = async (path) => {
  while (!existsSync(path)) await new Promise((r) => setTimeout(r, 20));
};
let signedIn = existsSync(SIGNED_IN);
let signedInHere = false;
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
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'login', name: 'Login' }] });
    } else if (msg.method === 'session/new') {
      if (signedInHere && RELAUNCH_AFTER_SIGN_IN) {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Restart to finish signing in' } });
      } else {
        reply({ sessionId: signedIn ? 'sess-after' : 'sess-before' });
      }
    } else if (msg.method === 'session/prompt') {
      const text = msg.params.prompt.map((block) => block.text ?? '').join('');
      note((signedIn ? 'signed-in prompt:' : 'prompt:') + text.slice(text.lastIndexOf('\\n') + 1));
      if (signedIn) {
        reply({ stopReason: 'end_turn' });
      } else {
        until(${JSON.stringify(files.failFirst)}).then(() =>
          write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } }),
        );
      }
    } else if (msg.method === 'authenticate') {
      note('authenticate');
      until(${JSON.stringify(files.signIn)}).then(() => {
        signedIn = true;
        signedInHere = true;
        writeFileSync(SIGNED_IN, '');
        reply({});
      });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: 'Gated Reauth Agent', command: 'node', args: [agentPath] }]),
  );
}

type AgentFault =
  | 'none'
  | 'sees-the-sign-in-after-a-relaunch'
  | 'dies-on-reopen'
  | 'fails-to-reopen'
  | 'never-answers-the-first-reopen'
  | 'replays-for-long'
  | 'has-no-time-for-modes-at-first'
  | 'ignores-modes-on-reopen'
  | 'dies-on-a-mode-after-a-reopen'
  | 'ignores-modes-after-a-sign-in'
  | 'ignores-modes-after-a-relaunch'
  | 'refuses-modes-after-a-relaunch'
  | 'reports-no-modes-after-a-relaunch'
  | 'dies-on-a-mode-after-a-relaunch'
  | 'dies-once-after-a-relaunch';

const LONG_REPLAY_MS = 4_000;

function writeRememberingAgentEntry(
  localDir: string,
  id: string,
  files: { readonly memory: string; readonly signedOut: string; readonly heard: string },
  capabilities: Readonly<Record<string, unknown>>,
  fault: AgentFault = 'none',
): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const MEMORY = ${JSON.stringify(files.memory)};
const SIGNED_OUT = ${JSON.stringify(files.signedOut)};
const HEARD = ${JSON.stringify(files.heard)};
const FAULT = ${JSON.stringify(fault)};
const RELAUNCHED = existsSync(MEMORY);
const heard = () => (existsSync(HEARD) ? readFileSync(HEARD, 'utf8') : '');
const LAUNCHES = heard().split('initialize').length;
let reopened = false;
let repliesToModes = true;
let signedInHere = false;
let refusesSessions = existsSync(SIGNED_OUT);
const recall = () => (existsSync(MEMORY) ? JSON.parse(readFileSync(MEMORY, 'utf8')) : {});
const remember = (sessions) => writeFileSync(MEMORY, JSON.stringify(sessions));
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const MODES = {
  currentModeId: 'ask',
  availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'plan', name: 'Plan' }],
};
const open = new Set();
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
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => write({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    const say = (sessionUpdate, text) =>
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: msg.params.sessionId, update: { sessionUpdate, content: { type: 'text', text } } },
      });
    const sessions = recall();
    const firstReopen = !/session\\/(resume|load)/.test(heard());
    if (msg.method === 'session/set_mode') appendFileSync(HEARD, 'mode ' + msg.params.modeId + '\\n');
    else if (msg.method !== 'session/prompt') appendFileSync(HEARD, msg.method + '\\n');
    if (msg.method === 'initialize') {
      reply({
        protocolVersion: 1,
        agentCapabilities: ${JSON.stringify(capabilities)},
        authMethods: [{ id: 'test_login', name: 'Test Login' }],
      });
      if (LAUNCHES === 2 && FAULT === 'dies-once-after-a-relaunch') process.stdout.write('', () => process.exit(1));
    } else if (msg.method === 'authenticate') {
      rmSync(SIGNED_OUT, { force: true });
      refusesSessions = FAULT === 'sees-the-sign-in-after-a-relaunch';
      signedInHere = true;
      reply({});
    } else if (['session/new', 'session/load', 'session/resume'].includes(msg.method)) {
      reopened = msg.method !== 'session/new';
      if (reopened && FAULT === 'dies-on-reopen') process.exit(1);
      if (reopened && firstReopen && FAULT === 'never-answers-the-first-reopen') continue;
      const sessionId = msg.params.sessionId ?? 'session-' + (Object.keys(sessions).length + 1);
      if (refusesSessions) {
        fail(-32000, 'Authentication required');
      } else if (msg.method !== 'session/new' && sessions[sessionId] === undefined) {
        fail(-32002, 'unknown session');
      } else if (reopened && FAULT === 'fails-to-reopen') {
        fail(-32603, 'the saved history is locked');
      } else if (reopened && FAULT === 'replays-for-long') {
        const endsAt = Date.now() + ${LONG_REPLAY_MS};
        const replaying = setInterval(() => {
          say('user_message_chunk', '.');
          if (Date.now() < endsAt) return;
          clearInterval(replaying);
          open.add(sessionId);
          reply({ modes: MODES });
        }, 100);
      } else {
        if (msg.method === 'session/new') remember({ ...sessions, [sessionId]: [] });
        if (msg.method === 'session/load') for (const text of sessions[sessionId]) say('user_message_chunk', text);
        open.add(sessionId);
        const offered = RELAUNCHED && FAULT === 'reports-no-modes-after-a-relaunch' ? {} : { modes: MODES };
        reply(msg.method === 'session/new' ? { sessionId, ...offered } : offered);
        if (reopened && firstReopen && FAULT === 'has-no-time-for-modes-at-first') {
          repliesToModes = false;
          setInterval(() => say('user_message_chunk', '.'), 100);
        }
      }
    } else if (msg.method === 'session/set_mode' && !repliesToModes) {
      continue;
    } else if (msg.method === 'session/set_mode' && reopened && FAULT.endsWith('-on-reopen')) {
      continue;
    } else if (msg.method === 'session/set_mode' && reopened && FAULT === 'dies-on-a-mode-after-a-reopen') {
      process.exit(1);
    } else if (msg.method === 'session/set_mode' && RELAUNCHED && FAULT === 'dies-on-a-mode-after-a-relaunch') {
      process.exit(1);
    } else if (msg.method === 'session/set_mode' && signedInHere && FAULT === 'ignores-modes-after-a-sign-in') {
      continue;
    } else if (msg.method === 'session/set_mode' && RELAUNCHED && FAULT === 'ignores-modes-after-a-relaunch') {
      continue;
    } else if (msg.method === 'session/set_mode' && RELAUNCHED && FAULT === 'refuses-modes-after-a-relaunch') {
      fail(-32602, 'unknown mode');
    } else if (msg.method === 'session/prompt') {
      const { sessionId } = msg.params;
      const text = msg.params.prompt.map((block) => block.text ?? '').join('').split('\\n').at(-1);
      appendFileSync(HEARD, 'prompt ' + text + '\\n');
      if (existsSync(SIGNED_OUT)) {
        refusesSessions = true;
        fail(-32000, 'Authentication required');
      } else if (!open.has(sessionId)) {
        fail(-32002, 'session is not open');
      } else {
        const told = [...sessions[sessionId], text];
        remember({ ...sessions, [sessionId]: told });
        say('agent_message_chunk', 'heard: ' + told.join(' | '));
        reply({ stopReason: 'end_turn' });
      }
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: 'Remembering Agent', command: 'node', args: [agentPath] }]),
  );
}

function writeClaudeShapeAuthExpiringAgentEntry(localDir: string, id: string): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const AUTH_METHODS = [
  { id: 'claude_login', name: 'Sign in with Claude', description: 'Reauth via Claude' },
];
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
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (error) => write({ jsonrpc: '2.0', id: msg.id, error });
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: AUTH_METHODS });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 'sess-claude' });
    } else if (msg.method === 'session/prompt') {
      fail({
        code: -32603,
        message: 'Internal error: Failed to authenticate: OAuth session expired and could not be refreshed',
        data: { errorKind: 'authentication_failed' },
      });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: 'Claude-Shape Agent', command: 'node', args: [agentPath] }]),
  );
}

function writeStartupCredentialAgentEntry(localDir: string, id: string, markerPath: string): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
import { existsSync, writeFileSync } from 'node:fs';
const MARKER = ${JSON.stringify(markerPath)};
const AUTHED_AT_START = existsSync(MARKER);
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const AUTH_METHODS = [{ id: 'test_login', name: 'Test Login' }];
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
    if (msg.method === 'initialize') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: {}, authMethods: AUTH_METHODS },
      });
    } else if (msg.method === 'authenticate') {
      writeFileSync(MARKER, '');
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/new') {
      if (AUTHED_AT_START) {
        write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'startup-cred-session' } });
      } else {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: 'Authentication required' },
        });
      }
    } else if (msg.method === 'session/prompt') {
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    } else if (msg.id !== undefined) {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath] }]),
  );
}

function writeSilentAuthAgentEntry(
  localDir: string,
  id: string,
  markerPath: string,
  deviceCodeProse = false,
): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
import { existsSync } from 'node:fs';
const MARKER = ${JSON.stringify(markerPath)};
const PROSE = ${JSON.stringify(deviceCodeProse)};
if (PROSE) process.stderr.write('npm warn Unknown env config "_jsr-registry".\\n');
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const AUTH_METHODS = [{ id: 'test_login', name: 'Test Login' }];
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
    if (msg.method === 'initialize') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: {}, authMethods: AUTH_METHODS },
      });
    } else if (msg.method === 'authenticate') {
      if (PROSE) process.stderr.write('[auth] Enter this code in your browser: CRQT-NXNT\\n');
      // No reply, ever: the sign-in went to a browser nobody came back from.
    } else if (msg.method === 'session/new') {
      if (existsSync(MARKER)) {
        write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'silent-auth-session' } });
      } else {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: 'Authentication required' },
        });
      }
    } else if (msg.method === 'session/prompt') {
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    } else if (msg.id !== undefined) {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath] }]),
  );
}

function writeSessionThenPromptAuthAgentEntry(
  localDir: string,
  id: string,
  markerPath: string,
): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
import { existsSync } from 'node:fs';
const MARKER = ${JSON.stringify(markerPath)};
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
    if (msg.method === 'initialize') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
      });
    } else if (msg.method === 'session/new') {
      write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'session-before-auth' } });
    } else if (msg.method === 'session/prompt') {
      if (existsSync(MARKER)) {
        write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: 'Authentication required' },
        });
      }
    } else if (msg.id !== undefined) {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath] }]),
  );
}

type StatusEvent = Extract<ThreadEvent, { kind: 'status' }>;

const collectStatuses = (into: StatusEvent[]) => (frame: ThreadServerFrame) => {
  const push = (event: ThreadEvent): void => {
    if (event.kind === 'status') into.push(event);
  };
  if (frame.op === 'event') push(frame.event);
  if (frame.op === 'events') for (const event of frame.events) push(event);
};

describe('AcpThreadManager auth classification', () => {
  const withStatus = (statuses: StatusEvent[], status: string): StatusEvent | undefined =>
    statuses.find((e) => e.status === status);

  test('an auth-required session/new failure parks on sign-in with the advertised methods', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeSessionFailingAgentEntry(localDir, 'auth-agent', {
      code: -32000,
      message: 'Authentication required',
      data: { detail: 'x' },
    });
    const manager = makeManager(contentDir, localDir);
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'auth-agent' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(
      () => withStatus(statuses, 'auth_required') !== undefined,
      15_000,
      `auth_required; got ${JSON.stringify(statuses.map((e) => e.status))}`,
    );
    expect(manager.getInfo(info.threadId)?.status).toBe('auth_required');

    const event = withStatus(statuses, 'auth_required');
    expect(event?.failure?.reason).toBe('auth-required');
    expect(event?.failure?.authMethods).toEqual([
      { id: 'test_login', name: 'Test Login', description: 'Sign in via test' },
    ]);
    expect(event?.failure?.agentMessage).toBe('Authentication required');
    expect(event?.failure?.machineDetail).toContain('"detail":"x"');
    expect(event?.detail ?? '').not.toContain('"detail":"x"');

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('a sign-in prompt keeps the stderr tail out of the disclosure', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeSessionFailingAgentEntry(
      localDir,
      'noisy-auth-agent',
      { code: -32000, message: 'Authentication required', data: { detail: 'run /login first' } },
      'npm warn Unknown env config "_jsr-registry".',
    );
    const manager = makeManager(contentDir, localDir);
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'noisy-auth-agent' },
    });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(
      () => withStatus(statuses, 'auth_required') !== undefined,
      15_000,
      `auth_required; got ${JSON.stringify(statuses.map((e) => e.status))}`,
    );

    const detail = withStatus(statuses, 'auth_required')?.failure?.machineDetail ?? '';
    expect(detail).toContain('run /login first');
    expect(detail).not.toContain('npm warn');

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('a non-auth session/new failure is an error, not a sign-in prompt, and kills the agent', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeSessionFailingAgentEntry(
      localDir,
      'broken-agent',
      {
        code: -32603,
        message: 'Failed to initialize session services',
        data: { cause: 'services' },
      },
      'boot: loading services',
    );
    const manager = makeManager(contentDir, localDir);
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'broken-agent' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(
      () => withStatus(statuses, 'error') !== undefined,
      15_000,
      `error; got ${JSON.stringify(statuses.map((e) => e.status))}`,
    );
    expect(manager.getInfo(info.threadId)?.status).toBe('error');

    expect(withStatus(statuses, 'auth_required')).toBeUndefined();
    const event = withStatus(statuses, 'error');
    expect(event?.failure?.reason).toBe('session-setup');
    expect(event?.failure?.agentMessage).toBe('Failed to initialize session services');
    expect(event?.failure?.machineDetail).toContain('"cause":"services"');
    expect(event?.failure?.machineDetail).toContain('boot: loading services');

    await waitUntil(
      () => internals(manager).child(info.threadId) === null,
      10_000,
      'agent child torn down',
    );

    await manager.closeThread(info.threadId);
  }, 30_000);

  test.each([
    'short',
    'cut-through-credentials',
    'colon-free',
    'long-stderr',
    'large-tail',
  ] as const)(
    'a %s session/new error payload is redacted before it reaches the failure detail',
    async (shape) => {
      const contentDir = tmp();
      const localDir = tmp();
      writeSessionFailingAgentEntry(
        localDir,
        'leaky-data-agent',
        {
          code: -32603,
          message: 'Failed to initialize session services',
          data: {
            cause: 'services',
            padding: shape === 'short' ? '' : 'x'.repeat(220),
            registry:
              shape === 'colon-free'
                ? 'https://0123456789abcdef@pypi.company.com/simple'
                : `https://alice:fixture-secret${'z'.repeat(80)}@registry.example.test/pkg`,
            header: 'Authorization: Bearer fixture-token',
          },
        },
        shape === 'large-tail'
          ? [...Array.from({ length: 39 }, () => 'x'.repeat(480)), 'boot: loading services'].join(
              '\n',
            )
          : shape === 'colon-free'
            ? 'boot: loading services https://fedcba9876543210@pypi.company.com/simple'
            : `boot: loading services https://bob:fixture-tail-secret${shape === 'long-stderr' ? 'z'.repeat(600) : ''}@registry.example.test/pkg`,
      );
      const manager = makeManager(contentDir, localDir);
      const statuses: StatusEvent[] = [];
      const info = await manager.createThread({
        agent: { source: 'custom', id: 'leaky-data-agent' },
      });
      await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
      await waitUntil(
        () => withStatus(statuses, 'error') !== undefined,
        15_000,
        `error; got ${JSON.stringify(statuses.map((e) => e.status))}`,
      );
      const event = withStatus(statuses, 'error');
      expect(event?.failure?.reason).toBe('session-setup');
      const detail = event?.failure?.machineDetail ?? '';
      expect(detail).toContain('"cause":"services"');
      expect(detail).toContain('boot: loading services');
      expect(detail).not.toMatch(
        /fixture-secret|fixture-token|fixture-tail-secret|0123456789abcdef|fedcba9876543210/,
      );
      expect(detail.length).toBeLessThanOrEqual(16_000);

      await manager.closeThread(info.threadId);
    },
    30_000,
  );

  test('closing a failed thread archives it instead of erasing its evidence', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeSessionFailingAgentEntry(localDir, 'broken-agent', {
      code: -32603,
      message: 'Failed to initialize session services',
      data: { cause: 'services' },
    });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'broken-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'error', 15_000, 'error');

    await manager.closeThread(info.threadId);
    expect(manager.getInfo(info.threadId)).toBeDefined();
    expect(manager.getInfo(info.threadId)?.archived).toBe(true);
  }, 30_000);

  test('signing in re-opens the session on the same agent process', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeAuthenticatingAgentEntry(localDir, 'signin-agent');
    const manager = makeManager(contentDir, localDir);
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'signin-agent' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(
      () => withStatus(statuses, 'auth_required') !== undefined,
      15_000,
      `auth_required; got ${JSON.stringify(statuses.map((e) => e.status))}`,
    );
    expect(withStatus(statuses, 'auth_required')?.failure?.authMethods).toEqual([
      { id: 'test_login', name: 'Test Login', description: 'Sign in via test' },
      { id: 'test_env', name: 'Env Login', kind: 'env_var' },
    ]);

    const child = internals(manager).child(info.threadId);
    expect(child).toBeDefined();

    const signedIn = await manager.authenticateThread(info.threadId, 'test_login');
    expect(signedIn.status).toBe('ready');
    expect(manager.getInfo(info.threadId)?.status).toBe('ready');
    expect(internals(manager).child(info.threadId)).toBe(child);

    manager.sendPrompt(info.threadId, 'hello');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    await waitUntil(() => !internals(manager).turnActive(info.threadId), 10_000, 'turn ended');

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('a session the agent refuses after a successful sign-in is a setup failure, not a new sign-in', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeAuthenticatingAgentEntry(
      localDir,
      'signin-then-refused',
      undefined,
      'rejects-the-session',
    );
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const manager = makeManager(contentDir, localDir, { log: capturingLog(lines) });
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'signin-then-refused' },
    });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(
      () => withStatus(statuses, 'auth_required') !== undefined,
      15_000,
      `auth_required; got ${JSON.stringify(statuses.map((e) => e.status))}`,
    );

    const settled: { outcome: { error: unknown } | { info: ThreadInfo } | null } = {
      outcome: null,
    };
    const signIn = manager.authenticateThread(info.threadId, 'test_login').then(
      (signedIn) => {
        settled.outcome = { info: signedIn };
      },
      (error: unknown) => {
        settled.outcome = { error };
      },
    );
    const assertion: { failure: { err: unknown } | null } = { failure: null };
    try {
      await waitUntil(
        () => settled.outcome !== null,
        15_000,
        'the sign-in call to settle after authenticate and session/new',
      );
      expect(settled.outcome).toMatchObject({
        error: { code: 'spawn-failed', message: 'session setup failed: workspace is not usable' },
      });
      await waitUntil(
        () => withStatus(statuses, 'error') !== undefined,
        5_000,
        `error; got ${JSON.stringify(statuses.map((e) => e.status))}`,
      );
      expect(withStatus(statuses, 'error')?.failure).toMatchObject({
        reason: 'session-setup',
        agentMessage: 'workspace is not usable',
      });
      expect(statuses.filter((e) => e.status === 'auth_required')).toHaveLength(1);
    } catch (err) {
      assertion.failure = { err };
    }
    await manager.closeThread(info.threadId);
    await signIn;
    const failureLogWriteStarted = statuses.some(
      (event) =>
        event.status === 'error' &&
        event.failure !== undefined &&
        isAcpLaunchFailureReason(event.failure.reason),
    );
    const cleanup = !failureLogWriteStarted
      ? null
      : await launchFailureLogSettled(localDir, info.threadId, lines).then(
          () => null,
          (err: unknown) => ({ err }),
        );
    if (assertion.failure !== null && cleanup !== null)
      throw new AggregateError(
        [assertion.failure.err, cleanup.err],
        'an assertion failed, and the launch failure log write did not settle',
      );
    if (assertion.failure !== null) throw assertion.failure.err;
    if (cleanup !== null) throw cleanup.err;
  }, 30_000);

  async function signInAfterDroppedFirstMessage(): Promise<{
    manager: AcpThreadManager;
    threadId: string;
    events: ThreadEvent[];
    promptsReceived: () => string[];
  }> {
    const contentDir = tmp();
    const localDir = tmp();
    const journal = join(localDir, 'prompts.jsonl');
    writeAuthenticatingAgentEntry(localDir, 'signin-agent', journal);
    const manager = makeManager(contentDir, localDir);
    const events: ThreadEvent[] = [];
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'signin-agent' },
      prompt: 'Summarize the notes in q3.md',
      titleHint: 'Summarize my notes',
    });
    await manager.subscribe(info.threadId, 0, (frame) => {
      if (frame.op === 'event') events.push(frame.event);
      if (frame.op === 'events') events.push(...frame.events);
    });
    await waitUntil(
      () => events.some((event) => event.kind === 'status' && event.status === 'auth_required'),
      15_000,
      'auth_required',
    );
    const signedIn = await manager.authenticateThread(info.threadId, 'test_login');
    expect(signedIn.status).toBe('ready');
    expect(internals(manager).turnActive(info.threadId)).toBe(false);
    const promptsReceived = (): string[] =>
      existsSync(journal)
        ? readFileSync(journal, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as string)
        : [];
    return { manager, threadId: info.threadId, events, promptsReceived };
  }

  async function runTurn(manager: AcpThreadManager, threadId: string, events: ThreadEvent[]) {
    await waitUntil(() => internals(manager).turnActive(threadId), 5_000, 'turn active');
    await waitUntil(() => !internals(manager).turnActive(threadId), 10_000, 'turn ended');
    await waitUntil(
      () => events.some((event) => event.kind === 'turn_ended'),
      5_000,
      'turn ended event',
    );
  }

  test('a first message dropped at sign-in waits for the person, and sending it after signing in delivers it once', async () => {
    const { manager, threadId, events, promptsReceived } = await signInAfterDroppedFirstMessage();
    expect(promptsReceived()).toEqual([]);

    manager.sendPrompt(threadId, 'Summarize the notes in q3.md', undefined, 'Summarize my notes');
    await runTurn(manager, threadId, events);

    expect(
      events.flatMap((event) =>
        event.kind === 'user_message' ? [[event.content, event.beforeReady ?? false]] : [],
      ),
    ).toEqual([
      ['Summarize the notes in q3.md', true],
      ['Summarize the notes in q3.md', false],
    ]);
    expect(promptsReceived()).toEqual(['Summarize the notes in q3.md']);
    expect(manager.getInfo(threadId)?.title).toContain('Summarize my notes');
  }, 30_000);

  test('the wording of a first message dropped at sign-in does not title the next message sent instead', async () => {
    const { manager, threadId, events } = await signInAfterDroppedFirstMessage();

    manager.sendPrompt(threadId, 'Draft a reply to Dana');
    await runTurn(manager, threadId, events);

    expect(manager.getInfo(threadId)?.title).toContain('Draft a reply to Dana');
  }, 30_000);

  test('a rejected sign-in parks the thread back on sign-in with a fresh notice', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeAuthenticatingAgentEntry(localDir, 'signin-agent');
    const manager = makeManager(contentDir, localDir);
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'signin-agent' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    const authNotices = (): StatusEvent[] => statuses.filter((e) => e.status === 'auth_required');
    await waitUntil(() => authNotices().length > 0, 15_000, 'auth_required');

    await expect(manager.authenticateThread(info.threadId, 'not_a_method')).rejects.toThrow(
      /unknown auth method/,
    );
    expect(manager.getInfo(info.threadId)?.status).toBe('auth_required');
    await waitUntil(() => authNotices().length > 1, 10_000, 'a second sign-in notice');
    const latest = authNotices().at(-1);
    expect(latest?.failure?.reason).toBe('auth-required');
    expect(latest?.failure?.agentMessage).toBe('unknown auth method');
    expect(latest?.failure?.authMethods?.map((m) => m.id)).toEqual(['test_login', 'test_env']);

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('signing in a thread that never asked for one is refused', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeAuthenticatingAgentEntry(localDir, 'signin-agent');
    const manager = makeManager(contentDir, localDir);
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'signin-agent' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(() => withStatus(statuses, 'auth_required') !== undefined, 15_000, 'auth');
    await manager.authenticateThread(info.threadId, 'test_login');

    await expect(manager.authenticateThread(info.threadId, 'test_login')).rejects.toThrow(
      /not waiting for a sign-in/,
    );

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('a sign-in prompt keeps what the agent printed during the sign-in', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const marker = join(tmp(), 'signed-in-elsewhere');
    writeSilentAuthAgentEntry(localDir, 'coded-auth', marker, true);
    const manager = makeManager(contentDir, localDir, { authenticateTimeoutMs: 1_500 });
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'coded-auth' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(() => withStatus(statuses, 'auth_required') !== undefined, 15_000, 'auth');

    expect(withStatus(statuses, 'auth_required')?.failure?.machineDetail ?? '').not.toContain(
      'npm warn',
    );

    await expect(manager.authenticateThread(info.threadId, 'test_login')).rejects.toThrow(
      /didn't complete in time/,
    );

    await waitUntil(
      () => statuses.filter((e) => e.status === 'auth_required').length >= 2,
      10_000,
      'the sign-in failure to re-prompt',
    );
    const detail = statuses.filter((e) => e.status === 'auth_required').at(-1)
      ?.failure?.machineDetail;
    expect(detail).toContain('CRQT-NXNT');
    expect(detail).not.toContain('npm warn');

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('a sign-in in flight publishes the agent output live, then clears it', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const marker = join(tmp(), 'signed-in-elsewhere');
    writeSilentAuthAgentEntry(localDir, 'live-code-auth', marker, true);
    const manager = makeManager(contentDir, localDir, { authenticateTimeoutMs: 1_500 });
    const statuses: StatusEvent[] = [];
    const infos: ThreadInfo[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'live-code-auth' } });
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      collectStatuses(statuses)(frame);
      if (frame.op === 'info') infos.push(frame.info);
    });
    await waitUntil(() => withStatus(statuses, 'auth_required') !== undefined, 15_000, 'auth');

    const signIn = manager
      .authenticateThread(info.threadId, 'test_login')
      .then(() => null)
      .catch((err: unknown) => err);

    await waitUntil(
      () => infos.some((i) => (i.signInOutput ?? []).some((l) => l.includes('CRQT-NXNT'))),
      10_000,
      `the code to publish; got ${JSON.stringify(infos.map((i) => i.signInOutput))}`,
    );
    const published = infos.flatMap((i) => i.signInOutput ?? []);
    expect(published.join('\n')).not.toContain('npm warn');

    expect(String(await signIn)).toMatch(/didn't complete in time/);
    await waitUntil(
      () => manager.getInfo(info.threadId)?.signInOutput === undefined,
      10_000,
      'the sign-in output to clear',
    );

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('a sign-in the running agent cannot see relaunches instead of re-prompting', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const marker = join(tmp(), 'credential-written-by-authenticate');
    writeStartupCredentialAgentEntry(localDir, 'startup-cred', marker);
    const manager = makeManager(contentDir, localDir);
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'startup-cred' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(() => withStatus(statuses, 'auth_required') !== undefined, 15_000, 'auth');
    const promptsBeforeSignIn = statuses.filter((e) => e.status === 'auth_required').length;

    const signedIn = await manager.authenticateThread(info.threadId, 'test_login');

    expect(signedIn.status).toBe('ready');
    expect(manager.getInfo(info.threadId)?.status).toBe('ready');
    expect(statuses.filter((e) => e.status === 'auth_required').length).toBe(promptsBeforeSignIn);

    const events: ThreadEvent[] = [];
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') events.push(frame.event);
      if (frame.op === 'events') events.push(...frame.events);
    });
    manager.sendPrompt(info.threadId, 'hello');
    await waitUntil(() => events.some((e) => e.kind === 'turn_ended'), 15_000, 'a completed turn');

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('a relaunch that fails before reporting parks the sign-in back where the user can act', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const marker = join(tmp(), 'credential-written-by-authenticate');
    writeStartupCredentialAgentEntry(localDir, 'vanishing-agent', marker);
    const manager = makeManager(contentDir, localDir);
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'vanishing-agent' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(() => withStatus(statuses, 'auth_required') !== undefined, 15_000, 'auth');

    writeFileSync(join(localDir, 'acp-agents.json'), JSON.stringify([]));

    await expect(manager.authenticateThread(info.threadId, 'test_login')).rejects.toThrow();

    const settled = manager.getInfo(info.threadId)?.status;
    expect(settled).not.toBe('authenticating');
    expect(settled).toBe('auth_required');
    await expect(manager.retryThread(info.threadId)).rejects.toThrow(/no longer available/);

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('a relaunch does not inherit the finished sign-in output', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const marker = join(tmp(), 'credential-written-by-authenticate');
    writeStartupCredentialAgentEntry(localDir, 'buffer-scope', marker);
    const manager = makeManager(contentDir, localDir);
    const infos: ThreadInfo[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'buffer-scope' } });
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'info') infos.push(frame.info);
    });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'auth_required',
      15_000,
      'auth',
    );

    const signedIn = await manager.authenticateThread(info.threadId, 'test_login');
    expect(signedIn.status).toBe('ready');

    expect(manager.getInfo(info.threadId)?.signInOutput).toBeUndefined();
    expect(infos.at(-1)?.signInOutput).toBeUndefined();

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('sign-in output never reaches the persisted meta', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const marker = join(tmp(), 'credential-written-by-authenticate');
    writeStartupCredentialAgentEntry(localDir, 'meta-scope', marker);
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const events: ThreadEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'meta-scope' } });
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') events.push(frame.event);
      if (frame.op === 'events') events.push(...frame.events);
    });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'auth_required',
      15_000,
      'auth',
    );
    await manager.authenticateThread(info.threadId, 'test_login');

    manager.sendPrompt(info.threadId, 'hello');
    await waitUntil(() => events.some((e) => e.kind === 'turn_ended'), 15_000, 'a completed turn');
    await manager.closeThread(info.threadId);

    const metaPath = join(localDir, 'threads', `${info.threadId}.meta.json`);
    await waitUntil(() => existsSync(metaPath), 10_000, `the archived meta at ${metaPath}`);
    expect(readFileSync(metaPath, 'utf8')).not.toContain('signInOutput');
  }, 40_000);

  test('an unanswered sign-in gives up on its own and leaves the thread usable', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const marker = join(tmp(), 'signed-in-elsewhere');
    writeSilentAuthAgentEntry(localDir, 'silent-auth', marker);
    const manager = makeManager(contentDir, localDir, { authenticateTimeoutMs: 200 });
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'silent-auth' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(() => withStatus(statuses, 'auth_required') !== undefined, 15_000, 'auth');

    await expect(manager.authenticateThread(info.threadId, 'test_login')).rejects.toThrow(
      /didn't complete in time/,
    );
    expect(manager.getInfo(info.threadId)?.status).toBe('auth_required');
    const latest = statuses.filter((e) => e.status === 'auth_required').at(-1);
    expect(latest?.failure?.authMethods?.map((m) => m.id)).toEqual(['test_login']);

    writeFileSync(marker, '');
    const retried = await manager.retryThread(info.threadId);
    expect(retried.status).toBe('ready');

    const events: ThreadEvent[] = [];
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') events.push(frame.event);
      if (frame.op === 'events') events.push(...frame.events);
    });
    manager.sendPrompt(info.threadId, 'hello');
    await waitUntil(() => events.some((e) => e.kind === 'turn_ended'), 15_000, 'a completed turn');

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('a retry breaks an in-flight sign-in and owns the thread afterwards', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const marker = join(tmp(), 'signed-in-elsewhere');
    writeSilentAuthAgentEntry(localDir, 'silent-auth', marker);
    const manager = makeManager(contentDir, localDir);
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'silent-auth' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(() => withStatus(statuses, 'auth_required') !== undefined, 15_000, 'auth');

    const authNoticesBeforeRetry = statuses.filter((e) => e.status === 'auth_required').length;
    const signIn = manager
      .authenticateThread(info.threadId, 'test_login')
      .then(() => null)
      .catch((err: unknown) => err);
    expect(manager.getInfo(info.threadId)?.status).toBe('authenticating');

    writeFileSync(marker, '');
    const retried = await manager.retryThread(info.threadId);
    expect(retried.status).toBe('ready');

    expect(String(await signIn)).toMatch(/restarted/);
    expect(manager.getInfo(info.threadId)?.status).toBe('ready');
    await waitUntil(
      () => statuses.at(-1)?.status === 'ready',
      10_000,
      `ready to be the last status event; got ${JSON.stringify(statuses.map((e) => e.status))}`,
    );
    expect(statuses.filter((e) => e.status === 'auth_required').length).toBe(
      authNoticesBeforeRetry,
    );

    await manager.closeThread(info.threadId);
  }, 40_000);

  test('closing a chat during an in-flight sign-in reports the close, not a restart', async () => {
    const localDir = tmp();
    writeSilentAuthAgentEntry(localDir, 'silent-auth', join(tmp(), 'never-signed-in'));
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'silent-auth' } });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'auth_required',
      15_000,
      'auth',
    );
    const signIn = manager
      .authenticateThread(info.threadId, 'test_login')
      .then(() => null)
      .catch((err: unknown) => err);
    expect(manager.getInfo(info.threadId)?.status).toBe('authenticating');

    await manager.closeThread(info.threadId);

    expect(await signIn).toMatchObject({ reason: 'closed-during-operation' });
  }, 40_000);

  test.each(['opens-a-session', 'needs-a-relaunch'] as const)(
    'a message queued before a sign-in that %s waits for it, then goes out on the signed-in session',
    async (afterSignIn) => {
      const localDir = tmp();
      const files = {
        journal: join(localDir, 'journal'),
        failFirst: join(localDir, 'fail-first'),
        signIn: join(localDir, 'sign-in'),
      };
      writeGatedReauthAgentEntry(localDir, 'gated-reauth', files, afterSignIn);
      const manager = makeManager(tmp(), localDir);
      const info = await manager.createThread({ agent: { source: 'custom', id: 'gated-reauth' } });
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
      const journal = (): string[] =>
        existsSync(files.journal) ? readFileSync(files.journal, 'utf8').trim().split('\n') : [];

      manager.sendPrompt(info.threadId, 'first');
      await waitUntil(() => journal().length === 1, 15_000, 'the first prompt to arrive');
      manager.sendPrompt(info.threadId, 'second');
      const queued = manager.getInfo(info.threadId)?.queue?.[0];
      if (queued === undefined) throw new Error('the second message was not queued');
      writeFileSync(files.failFirst, '');
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'auth_required',
        15_000,
        'the first turn to park on sign-in',
      );

      const signIn = manager.authenticateThread(info.threadId, 'login');
      await waitUntil(() => journal().includes('authenticate'), 15_000, 'the sign-in to start');
      expect(manager.editQueued(info.threadId, queued.id, 'second, edited')).toBe(true);
      writeFileSync(files.signIn, '');
      await signIn;
      await waitUntil(() => journal().length === 3, 15_000, 'the queued message to go out');

      expect(journal()).toEqual([
        'prompt:first',
        'authenticate',
        'signed-in prompt:second, edited',
      ]);
    },
    40_000,
  );

  test('a message queued before a turn parked on sign-in goes out once a Retry relaunches a signed-in agent', async () => {
    const localDir = tmp();
    const files = {
      journal: join(localDir, 'journal'),
      failFirst: join(localDir, 'fail-first'),
      signIn: join(localDir, 'sign-in'),
    };
    writeGatedReauthAgentEntry(localDir, 'gated-reauth', files);
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gated-reauth' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    const journal = (): string[] =>
      existsSync(files.journal) ? readFileSync(files.journal, 'utf8').trim().split('\n') : [];

    manager.sendPrompt(info.threadId, 'first');
    await waitUntil(() => journal().length === 1, 15_000, 'the first prompt to arrive');
    manager.sendPrompt(info.threadId, 'second');
    writeFileSync(files.failFirst, '');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'auth_required',
      15_000,
      'the first turn to park on sign-in',
    );
    expect(manager.getInfo(info.threadId)?.queue?.map((m) => m.content)).toEqual(['second']);

    writeFileSync(`${files.signIn}.done`, '');
    await manager.retryThread(info.threadId);
    await waitUntil(() => journal().length === 2, 15_000, 'the queued message to go out');

    expect(journal()).toEqual(['prompt:first', 'signed-in prompt:second']);
    expect(manager.getInfo(info.threadId)?.queue).toBeUndefined();
  }, 40_000);

  test('a resend queued behind another message keeps the message it names across a second Try again', async () => {
    const localDir = tmp();
    const files = {
      journal: join(localDir, 'journal'),
      failFirst: join(localDir, 'fail-first'),
      signIn: join(localDir, 'sign-in'),
    };
    writeGatedReauthAgentEntry(localDir, 'gated-reauth', files);
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gated-reauth' } });
    const events: ThreadEvent[] = [];
    await manager.subscribe(info.threadId, 0, (frame) => {
      if (frame.op === 'event') events.push(frame.event);
      else if (frame.op === 'events') events.push(...frame.events);
    });
    const status = () => manager.getInfo(info.threadId)?.status;
    await waitUntil(() => status() === 'ready', 15_000, 'ready');
    const journal = (): string[] =>
      existsSync(files.journal) ? readFileSync(files.journal, 'utf8').trim().split('\n') : [];
    const userMessages = () =>
      events.flatMap((event, seq) => (event.kind === 'user_message' ? [{ seq, event }] : []));

    manager.sendPrompt(info.threadId, 'first');
    await waitUntil(() => journal().length === 1, 15_000, 'the first prompt to arrive');
    manager.sendPrompt(info.threadId, 'second');
    writeFileSync(files.failFirst, '');
    await waitUntil(
      () => status() === 'auth_required',
      15_000,
      'the first turn to park on sign-in',
    );
    const stranded = userMessages()[0]?.seq ?? -1;

    expect((await manager.retryThread(info.threadId)).status).toBe('ready');
    manager.sendPrompt(info.threadId, 'first', undefined, undefined, stranded);
    expect(manager.getInfo(info.threadId)?.queue).toMatchObject([
      { content: 'first', resendOfSeq: stranded },
    ]);
    await waitUntil(
      () => status() === 'auth_required' && journal().length === 2,
      15_000,
      'the queued message ahead of the resend to park on sign-in again',
    );

    writeFileSync(`${files.signIn}.done`, '');
    expect((await manager.retryThread(info.threadId)).status).toBe('ready');
    await waitUntil(
      () => journal().includes('signed-in prompt:first') && userMessages().length === 3,
      15_000,
      'the resend to go out after the second Try again',
    );

    expect(journal()).toEqual(['prompt:first', 'prompt:second', 'signed-in prompt:first']);
    const [, second, resent] = userMessages();
    expect(second?.event).toMatchObject({ content: 'second' });
    expect(second?.event).not.toHaveProperty('resendOfSeq');
    expect(resent?.event).toMatchObject({ content: 'first', resendOfSeq: stranded });

    await manager.closeThread(info.threadId);
  }, 40_000);

  test.each([
    ['the message ahead of it is answered', () => {}],
    [
      'it is sent now',
      (manager: AcpThreadManager, threadId: string) => {
        const [queued] = manager.getInfo(threadId)?.queue ?? [];
        expect(manager.sendQueuedNow(threadId, queued?.id ?? '')).toBe(true);
      },
    ],
  ])(
    'a resend queued behind another message is recorded as a resend of the message it names when %s',
    async (_when, release) => {
      const localDir = tmp();
      const files = {
        journal: join(localDir, 'journal'),
        failFirst: join(localDir, 'fail-first'),
        signIn: join(localDir, 'sign-in'),
      };
      writeGatedReauthAgentEntry(localDir, 'gated-reauth', files);
      const manager = makeManager(tmp(), localDir);
      const info = await manager.createThread({ agent: { source: 'custom', id: 'gated-reauth' } });
      const events: ThreadEvent[] = [];
      await manager.subscribe(info.threadId, 0, (frame) => {
        if (frame.op === 'event') events.push(frame.event);
        else if (frame.op === 'events') events.push(...frame.events);
      });
      const status = () => manager.getInfo(info.threadId)?.status;
      await waitUntil(() => status() === 'ready', 15_000, 'ready');
      const journal = (): string[] =>
        existsSync(files.journal) ? readFileSync(files.journal, 'utf8').trim().split('\n') : [];
      const userMessages = () =>
        events.flatMap((event, seq) => (event.kind === 'user_message' ? [{ seq, event }] : []));

      manager.sendPrompt(info.threadId, 'first');
      await waitUntil(() => journal().length === 1, 15_000, 'the first prompt to arrive');
      manager.sendPrompt(info.threadId, 'second');
      writeFileSync(files.failFirst, '');
      await waitUntil(
        () => status() === 'auth_required',
        15_000,
        'the first turn to park on sign-in',
      );
      const stranded = userMessages()[0]?.seq ?? -1;

      writeFileSync(`${files.signIn}.done`, '');
      expect((await manager.retryThread(info.threadId)).status).toBe('ready');
      manager.sendPrompt(info.threadId, 'first', undefined, undefined, stranded);
      expect(manager.getInfo(info.threadId)?.queue).toMatchObject([
        { content: 'first', resendOfSeq: stranded },
      ]);
      release(manager, info.threadId);
      await waitUntil(
        () => journal().includes('signed-in prompt:first') && userMessages().length === 3,
        15_000,
        'the resend to go out',
      );

      expect(journal()).toEqual([
        'prompt:first',
        'signed-in prompt:second',
        'signed-in prompt:first',
      ]);
      const [, second, resent] = userMessages();
      expect(second?.event).toMatchObject({ content: 'second' });
      expect(second?.event).not.toHaveProperty('resendOfSeq');
      expect(resent?.event).toMatchObject({ content: 'first', resendOfSeq: stranded });

      await manager.closeThread(info.threadId);
    },
    40_000,
  );

  test.each([
    [
      'removed',
      (manager: AcpThreadManager, threadId: string, id: string) => {
        manager.removeQueued(threadId, id);
        manager.sendPrompt(threadId, 'first');
      },
    ],
    [
      'edited',
      (manager: AcpThreadManager, threadId: string, id: string) => {
        manager.editQueued(threadId, id, 'first');
      },
    ],
  ])(
    'once a queued resend is %s, a message in the same words goes out as a new message',
    async (_change, change) => {
      const localDir = tmp();
      const files = {
        journal: join(localDir, 'journal'),
        failFirst: join(localDir, 'fail-first'),
        signIn: join(localDir, 'sign-in'),
      };
      writeGatedReauthAgentEntry(localDir, 'gated-reauth', files);
      const manager = makeManager(tmp(), localDir);
      const info = await manager.createThread({ agent: { source: 'custom', id: 'gated-reauth' } });
      const events: ThreadEvent[] = [];
      await manager.subscribe(info.threadId, 0, (frame) => {
        if (frame.op === 'event') events.push(frame.event);
        else if (frame.op === 'events') events.push(...frame.events);
      });
      const status = () => manager.getInfo(info.threadId)?.status;
      await waitUntil(() => status() === 'ready', 15_000, 'ready');
      const journal = (): string[] =>
        existsSync(files.journal) ? readFileSync(files.journal, 'utf8').trim().split('\n') : [];
      const userMessages = () =>
        events.flatMap((event, seq) => (event.kind === 'user_message' ? [{ seq, event }] : []));

      manager.sendPrompt(info.threadId, 'first');
      await waitUntil(
        () => journal().length === 1 && userMessages().length === 1,
        15_000,
        'the first prompt to arrive',
      );
      const original = userMessages()[0]?.seq ?? -1;
      manager.sendPrompt(info.threadId, 'first', undefined, undefined, original);
      const [queued] = manager.getInfo(info.threadId)?.queue ?? [];
      expect(queued).toMatchObject({ content: 'first', resendOfSeq: original });
      change(manager, info.threadId, queued?.id ?? '');
      expect(manager.getInfo(info.threadId)?.queue).toHaveLength(1);

      writeFileSync(files.failFirst, '');
      await waitUntil(
        () => status() === 'auth_required',
        15_000,
        'the first turn to park on sign-in',
      );
      writeFileSync(`${files.signIn}.done`, '');
      expect((await manager.retryThread(info.threadId)).status).toBe('ready');
      await waitUntil(
        () => journal().includes('signed-in prompt:first') && userMessages().length === 2,
        15_000,
        'the later message to go out',
      );

      const [, later] = userMessages();
      expect(later?.event).toMatchObject({ content: 'first' });
      expect(later?.event).not.toHaveProperty('resendOfSeq');

      await manager.closeThread(info.threadId);
    },
    40_000,
  );

  test('a session/prompt that rejects with AUTH_REQUIRED parks on sign-in, not on the opaque prompt error', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeMidTurnAuthExpiringAgentEntry(localDir, 'reauth-agent');
    const manager = makeManager(contentDir, localDir);
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'reauth-agent' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));

    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      15_000,
      `ready; got ${JSON.stringify(statuses.map((e) => e.status))}`,
    );

    manager.sendPrompt(info.threadId, 'hello');

    await waitUntil(
      () => withStatus(statuses, 'auth_required') !== undefined,
      15_000,
      `auth_required from prompt; got ${JSON.stringify(statuses.map((e) => e.status))}`,
    );

    const notice = withStatus(statuses, 'auth_required');
    expect(notice?.failure?.reason).toBe('auth-required');
    expect(notice?.failure?.agentMessage).toContain('OAuth session expired');
    expect(notice?.failure?.authMethods).toEqual([
      { id: 'reauth_login', name: 'Reauth Login', description: 'Sign back in' },
    ]);
    expect(withStatus(statuses, 'error')).toBeUndefined();
    expect(manager.getInfo(info.threadId)?.status).toBe('auth_required');

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('a Claude-shape `-32603` + errorKind=authentication_failed prompt rejection parks on sign-in', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeClaudeShapeAuthExpiringAgentEntry(localDir, 'claude-shape-agent');
    const manager = makeManager(contentDir, localDir);
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'claude-shape-agent' },
    });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));

    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      15_000,
      `ready; got ${JSON.stringify(statuses.map((e) => e.status))}`,
    );

    manager.sendPrompt(info.threadId, 'hello');

    await waitUntil(
      () => withStatus(statuses, 'auth_required') !== undefined,
      15_000,
      `auth_required from prompt; got ${JSON.stringify(statuses.map((e) => e.status))}`,
    );

    const notice = withStatus(statuses, 'auth_required');
    expect(notice?.failure?.reason).toBe('auth-required');
    expect(notice?.failure?.agentMessage).toContain('Failed to authenticate');
    expect(notice?.failure?.authMethods).toEqual([
      {
        id: 'claude_login',
        name: 'Sign in with Claude',
        description: 'Reauth via Claude',
      },
    ]);
    expect(withStatus(statuses, 'error')).toBeUndefined();
    expect(manager.getInfo(info.threadId)?.status).toBe('auth_required');

    await manager.closeThread(info.threadId);
  }, 30_000);
});

describe.concurrent('a chat whose sign-in ended in the middle', () => {
  const CAN_RESUME = { sessionCapabilities: { resume: {} } };
  const CAN_LOAD = { loadSession: true };

  async function signedOutInTheMiddle(
    ctx: TestContext,
    capabilities: Readonly<Record<string, unknown>>,
    fault?: AgentFault,
    options: Parameters<typeof makeManager>[2] = {},
    before: { readonly mode?: string; readonly queued?: string } = {},
  ) {
    const { expect, tmp, makeManager, waitUntil } = setup(ctx);
    const localDir = tmp();
    const files = {
      memory: join(localDir, 'memory.json'),
      signedOut: join(localDir, 'signed-out'),
      heard: join(localDir, 'heard'),
    };
    writeRememberingAgentEntry(localDir, 'rememberer', files, capabilities, fault);
    const manager = makeManager(tmp(), localDir, options);
    const { threadId } = await manager.createThread({
      agent: { source: 'custom', id: 'rememberer' },
    });
    const events: ThreadEvent[] = [];
    await manager.subscribe(threadId, 0, (frame) => {
      if (frame.op === 'events') events.push(...frame.events);
    });
    const settles = (status: ThreadInfo['status'], what: string) =>
      waitUntil(
        () =>
          manager.getInfo(threadId)?.status === status &&
          !internals(manager).turnActive(threadId) &&
          (manager.getInfo(threadId)?.queue?.length ?? 0) === (before.queued === undefined ? 0 : 1),
        15_000,
        what,
      );
    const isReady = () =>
      manager.getInfo(threadId)?.status === 'ready' && !internals(manager).turnActive(threadId);
    const ask = async (content: string): Promise<string> => {
      const before = (manager.getInfo(threadId)?.lastSeq ?? -1) + 1;
      manager.sendPrompt(threadId, content);
      await waitUntil(
        () => events.slice(before).some((event) => event.kind === 'turn_ended'),
        15_000,
        `the answer to ${content}`,
      );
      return events
        .slice(before)
        .flatMap((event) =>
          event.kind === 'session_update' &&
          event.update.sessionUpdate === 'agent_message_chunk' &&
          event.update.content.type === 'text'
            ? [event.update.content.text]
            : [],
        )
        .join('');
    };
    await waitUntil(isReady, 15_000, 'the first start');
    expect(await ask('the first chapter')).toBe('heard: the first chapter');
    await waitUntil(isReady, 15_000, 'the first answer');
    if (before.mode !== undefined) await manager.setMode(threadId, before.mode);
    writeFileSync(files.signedOut, '');
    manager.sendPrompt(threadId, 'now the second');
    if (before.queued !== undefined) manager.sendPrompt(threadId, before.queued);
    await settles('auth_required', 'the sign-in to be asked for');
    return {
      manager,
      threadId,
      events,
      ask,
      waitUntil,
      signInElsewhere: () => rmSync(files.signedOut, { force: true }),
      forgetSessions: () => writeFileSync(files.memory, '{}'),
      heard: () => readFileSync(files.heard, 'utf8').trim().split('\n'),
      startedOver: () => events.filter((event) => event.kind === 'agent_started_over').length,
    };
  }

  test.for([
    ['resume', CAN_RESUME, 'none'],
    ['load', CAN_LOAD, 'none'],
    ['resume after a relaunch', CAN_RESUME, 'sees-the-sign-in-after-a-relaunch'],
  ] as const)(
    'goes on in its session after Sign in: %s',
    { timeout: 60_000 },
    async ([, capabilities, fault], ctx) => {
      const { expect } = ctx;
      const chat = await signedOutInTheMiddle(ctx, capabilities, fault);
      expect((await chat.manager.authenticateThread(chat.threadId, 'test_login')).status).toBe(
        'ready',
      );
      expect(await chat.ask('now the second')).toBe('heard: the first chapter | now the second');
      expect(chat.startedOver()).toBe(0);
    },
  );

  test.for([
    ['resume', CAN_RESUME],
    ['load', CAN_LOAD],
  ] as const)(
    'goes on in its session after Try again: %s',
    { timeout: 60_000 },
    async ([, capabilities], ctx) => {
      const { expect } = ctx;
      const chat = await signedOutInTheMiddle(ctx, capabilities);
      chat.signInElsewhere();
      expect((await chat.manager.retryThread(chat.threadId)).status).toBe('ready');
      expect(await chat.ask('now the second')).toBe('heard: the first chapter | now the second');
      expect(chat.startedOver()).toBe(0);
    },
  );

  test('keeps its session when Try again comes before the sign-in', async (ctx) => {
    const { expect } = ctx;
    const chat = await signedOutInTheMiddle(ctx, CAN_RESUME);
    await expect(chat.manager.retryThread(chat.threadId)).rejects.toThrow();
    expect(chat.manager.getInfo(chat.threadId)?.status).toBe('auth_required');
    expect(() => chat.manager.sendPrompt(chat.threadId, 'too early')).toThrow(/no live agent/);

    await chat.manager.authenticateThread(chat.threadId, 'test_login');
    expect(await chat.ask('now the second')).toBe('heard: the first chapter | now the second');
    expect(chat.startedOver()).toBe(0);
  }, 60_000);

  test('goes on in the mode it was in', async (ctx) => {
    const { expect } = ctx;
    const chat = await signedOutInTheMiddle(ctx, CAN_RESUME);
    await chat.manager.setMode(chat.threadId, 'plan');
    await chat.manager.authenticateThread(chat.threadId, 'test_login');
    expect(chat.manager.getInfo(chat.threadId)?.modes?.currentModeId).toBe('plan');
  }, 60_000);

  test.for([
    ['ends its agent', 'dies-on-reopen', /./],
    ['is answered with an error', 'fails-to-reopen', /the saved history is locked/],
    ['ends its agent at the mode', 'dies-on-a-mode-after-a-reopen', /stopped before it had its/],
    ['leaves the mode unanswered', 'ignores-modes-on-reopen', /didn't answer/],
  ] as const)(
    'keeps the session after the first Try again and starts over at the second, in the same mode, when reopening %s',
    { timeout: 60_000 },
    async ([, fault, shown], ctx) => {
      const { expect } = ctx;
      const lines: { obj: Record<string, unknown>; msg: string }[] = [];
      const chat = await signedOutInTheMiddle(
        ctx,
        CAN_RESUME,
        fault,
        { retryReplyWithinMs: 6_000, log: capturingLog(lines) },
        { mode: 'plan' },
      );
      chat.signInElsewhere();
      await expect(chat.manager.retryThread(chat.threadId)).rejects.toThrow(shown);
      const failed = chat.manager.getInfo(chat.threadId);
      expect(failed?.status).toBe('error');
      expect(failed?.modes?.currentModeId).toBe('plan');
      expect(failed?.newChatSettingsStale).toBeUndefined();
      expect(internals(chat.manager).sessionId(chat.threadId)).toBe('session-1');
      expect(chat.heard().slice(-2)).toEqual(
        fault === 'dies-on-reopen' || fault === 'fails-to-reopen'
          ? ['initialize', 'session/resume']
          : ['session/resume', 'mode plan'],
      );
      expect(lines).toContainEqual({
        obj: expect.objectContaining({ status: 'error', detail: expect.stringMatching(shown) }),
        msg: '[acp-threads] thread failure status',
      });
      expect(chat.startedOver()).toBe(0);

      const restarted = await chat.manager.retryThread(chat.threadId);
      expect(restarted.status).toBe('ready');
      expect(restarted.modes?.currentModeId).toBe('plan');
      expect(await chat.ask('now the second')).toBe('heard: now the second');
      expect(chat.startedOver()).toBe(1);
    },
  );

  test('says after Sign in that the agent never took the mode back, and Try again then works', async (ctx) => {
    const { expect } = ctx;
    const chat = await signedOutInTheMiddle(
      ctx,
      CAN_RESUME,
      'ignores-modes-on-reopen',
      { handshakeTimeoutMs: 4_000 },
      { mode: 'plan' },
    );
    const failure = await chat.manager.authenticateThread(chat.threadId, 'test_login').then(
      () => null,
      (err: unknown) => err,
    );
    expect(chat.heard().at(-1)).toBe('mode plan');
    expect(failure).toMatchObject({
      code: 'spawn-failed',
      message: expect.stringMatching(/didn't answer/),
    });
    expect(chat.manager.getInfo(chat.threadId)?.status).toBe('error');
    expect((await chat.manager.retryThread(chat.threadId)).status).toBe('ready');
    expect(await chat.ask('now the second')).toBe('heard: now the second');
    expect(chat.startedOver()).toBe(1);
  }, 60_000);

  test.for(['Sign in', 'Try again'] as const)(
    'starts over at once when the agent no longer knows the session, and logs its answer: %s',
    { timeout: 60_000 },
    async (way, ctx) => {
      const { expect } = ctx;
      const lines: { obj: Record<string, unknown>; msg: string }[] = [];
      const chat = await signedOutInTheMiddle(ctx, CAN_RESUME, 'none', {
        log: capturingLog(lines),
      });
      chat.forgetSessions();
      if (way === 'Sign in') {
        await chat.manager.authenticateThread(chat.threadId, 'test_login');
      } else {
        chat.signInElsewhere();
        await chat.manager.retryThread(chat.threadId);
      }
      expect(await chat.ask('now the second')).toBe('heard: now the second');
      expect(chat.startedOver()).toBe(1);
      expect(lines).toContainEqual({
        obj: expect.objectContaining({
          cause: 'session-not-found',
          err: expect.objectContaining({ message: 'unknown session' }),
        }),
        msg: expect.stringContaining('it starts over'),
      });
    },
  );

  test('keeps its session when Try again replaces a sign-in whose reopening is not answered', async (ctx) => {
    const { expect } = ctx;
    const chat = await signedOutInTheMiddle(ctx, CAN_RESUME, 'never-answers-the-first-reopen');
    const signIn = chat.manager.authenticateThread(chat.threadId, 'test_login').then(
      () => null,
      (err: unknown) => err,
    );
    await chat.waitUntil(
      () => chat.heard().at(-1) === 'session/resume',
      15_000,
      'the reopening to reach the agent',
    );
    expect((await chat.manager.retryThread(chat.threadId)).status).toBe('ready');
    expect(await signIn).toMatchObject({ reason: 'restarted-during-sign-in' });
    expect(await chat.ask('now the second')).toBe('heard: the first chapter | now the second');
    expect(chat.startedOver()).toBe(0);
  }, 60_000);

  test('keeps the picked mode when Try again replaces a sign-in that is starting over', async (ctx) => {
    const { expect } = ctx;
    const chat = await signedOutInTheMiddle(
      ctx,
      CAN_RESUME,
      'ignores-modes-after-a-sign-in',
      {},
      { mode: 'plan' },
    );
    chat.forgetSessions();
    const signIn = chat.manager.authenticateThread(chat.threadId, 'test_login').then(
      () => null,
      (err: unknown) => err,
    );
    await chat.waitUntil(
      () => chat.heard().slice(-2).join() === 'session/new,mode plan',
      15_000,
      'the new session to be asked for the mode',
    );
    const reopened = await chat.manager.retryThread(chat.threadId);
    expect(reopened.modes?.currentModeId).toBe('plan');
    expect(chat.heard().slice(-2)).toEqual(['session/resume', 'mode plan']);
    expect(await signIn).toMatchObject({ reason: 'restarted-during-sign-in' });
    expect(await chat.ask('now the second')).toBe('heard: now the second');
    expect(chat.startedOver()).toBe(1);
  }, 60_000);

  test('keeps its session when a Try again runs out of time before the agent is asked to reopen it', async (ctx) => {
    const { expect } = ctx;
    const held = Promise.withResolvers<null>();
    let holds = false;
    const chat = await signedOutInTheMiddle(
      ctx,
      { ...CAN_RESUME, mcpCapabilities: { http: true } },
      'none',
      { retryReplyWithinMs: 3_000, getMcpHttp: async () => (holds ? held.promise : null) },
    );
    chat.signInElsewhere();
    holds = true;
    await expect(chat.manager.retryThread(chat.threadId)).rejects.toThrow(
      /ran out of time while preparing the session/,
    );
    expect(chat.heard().at(-1)).toBe('initialize');
    holds = false;
    held.resolve(null);
    expect((await chat.manager.retryThread(chat.threadId)).status).toBe('ready');
    expect(await chat.ask('now the second')).toBe('heard: the first chapter | now the second');
    expect(chat.startedOver()).toBe(0);
  }, 60_000);

  test('keeps its session when the agent ends before a Try again could ask it to reopen it', async (ctx) => {
    const { expect } = ctx;
    const held = Promise.withResolvers<null>();
    let holds = false;
    const chat = await signedOutInTheMiddle(
      ctx,
      { ...CAN_RESUME, mcpCapabilities: { http: true } },
      'dies-once-after-a-relaunch',
      { getMcpHttp: async () => (holds ? held.promise : null) },
    );
    chat.signInElsewhere();
    holds = true;
    const first = chat.manager.retryThread(chat.threadId).then(
      () => null,
      (err: unknown) => err,
    );
    await chat.waitUntil(
      () => chat.manager.getInfo(chat.threadId)?.status === 'exited',
      15_000,
      'the relaunched agent to end',
    );
    holds = false;
    held.resolve(null);
    expect(await first).toBeInstanceOf(Error);
    expect(chat.heard().at(-1)).toBe('initialize');

    expect((await chat.manager.retryThread(chat.threadId)).status).toBe('ready');
    expect(await chat.ask('now the second')).toBe('heard: the first chapter | now the second');
    expect(chat.startedOver()).toBe(0);
  }, 60_000);

  test('goes on in its mode when the agent replays a history for longer than the time for Try again', async (ctx) => {
    const { expect } = ctx;
    const chat = await signedOutInTheMiddle(
      ctx,
      CAN_LOAD,
      'replays-for-long',
      { retryReplyWithinMs: LONG_REPLAY_MS - 1_000 },
      { mode: 'plan' },
    );
    chat.signInElsewhere();
    const reopened = await chat.manager.retryThread(chat.threadId);
    expect(reopened.modes?.currentModeId).toBe('plan');
    expect(chat.heard().slice(-2)).toEqual(['session/load', 'mode plan']);
    expect(chat.startedOver()).toBe(0);
  }, 60_000);

  test('keeps its session when a history that goes on after the answer leaves a Try again no time for the settings', async (ctx) => {
    const { expect } = ctx;
    const chat = await signedOutInTheMiddle(
      ctx,
      CAN_LOAD,
      'has-no-time-for-modes-at-first',
      { retryReplyWithinMs: LONG_REPLAY_MS - 1_000 },
      { mode: 'plan' },
    );
    chat.signInElsewhere();
    await expect(chat.manager.retryThread(chat.threadId)).rejects.toThrow(/ran out of time/);

    const reopened = await chat.manager.retryThread(chat.threadId);
    expect(reopened.modes?.currentModeId).toBe('plan');
    expect(chat.heard().slice(-2)).toEqual(['session/load', 'mode plan']);
    expect(await chat.ask('now the second')).toBe('heard: the first chapter | now the second');
    expect(chat.startedOver()).toBe(0);
  }, 60_000);

  test.for([
    ['takes it', 'none', 'plan', undefined],
    [
      'refuses it',
      'refuses-modes-after-a-relaunch',
      'ask',
      [{ kind: 'mode', saved: 'plan', nowUsing: 'Ask' }],
    ],
    [
      'never answers it',
      'ignores-modes-after-a-relaunch',
      'ask',
      [{ kind: 'mode', saved: 'plan', nowUsing: 'Ask' }],
    ],
  ] as const)(
    'asks for the picked mode after starting over, before a queued message goes out, when the agent %s',
    { timeout: 60_000 },
    async ([, fault, current, stale], ctx) => {
      const { expect } = ctx;
      const chat = await signedOutInTheMiddle(
        ctx,
        {},
        fault,
        { retryReplyWithinMs: 6_000 },
        { mode: 'plan', queued: 'the queued one' },
      );
      chat.signInElsewhere();
      await chat.manager.retryThread(chat.threadId);
      await chat.waitUntil(
        () => chat.heard().at(-1) === 'prompt the queued one',
        15_000,
        'the queued message to reach the agent',
      );
      expect(chat.heard().slice(-3)).toEqual(['session/new', 'mode plan', 'prompt the queued one']);
      const info = chat.manager.getInfo(chat.threadId);
      expect(info?.modes?.currentModeId).toBe(current);
      expect(info?.newChatSettingsStale).toEqual(stale);
      expect(chat.startedOver()).toBe(1);
    },
  );

  test('says that the picked mode is gone when the agent reports no modes after starting over', async (ctx) => {
    const { expect } = ctx;
    const chat = await signedOutInTheMiddle(
      ctx,
      {},
      'reports-no-modes-after-a-relaunch',
      {},
      { mode: 'plan' },
    );
    chat.signInElsewhere();
    const reopened = await chat.manager.retryThread(chat.threadId);
    expect(reopened.modes).toBeNull();
    expect(reopened.newChatSettingsStale).toEqual([{ kind: 'mode', saved: 'plan' }]);
    expect(chat.heard().at(-1)).toBe('session/new');
  }, 60_000);

  test('says so when the agent ends while it is asked for the picked mode after starting over, and keeps that mode', async (ctx) => {
    const { expect } = ctx;
    const chat = await signedOutInTheMiddle(
      ctx,
      {},
      'dies-on-a-mode-after-a-relaunch',
      {},
      { mode: 'plan' },
    );
    chat.signInElsewhere();
    await expect(chat.manager.retryThread(chat.threadId)).rejects.toThrow(
      /stopped before it had its/,
    );
    expect(chat.heard().at(-1)).toBe('mode plan');
    const failed = chat.manager.getInfo(chat.threadId);
    expect(failed?.status).toBe('error');
    expect(failed?.modes?.currentModeId).toBe('plan');
  }, 60_000);

  test.for(['Sign in', 'Try again'] as const)(
    'says that the agent started over when it cannot open the session again: %s',
    { timeout: 60_000 },
    async (way, ctx) => {
      const { expect } = ctx;
      const chat = await signedOutInTheMiddle(ctx, {});
      if (way === 'Sign in') {
        await chat.manager.authenticateThread(chat.threadId, 'test_login');
      } else {
        chat.signInElsewhere();
        await chat.manager.retryThread(chat.threadId);
      }
      expect(await chat.ask('now the second')).toBe('heard: now the second');
      expect(chat.startedOver()).toBe(1);
    },
  );
});

describe('AcpThreadManager resumability signal', () => {
  test('a thread parked on sign-in never opened a session, and says so', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeSessionFailingAgentEntry(localDir, 'auth-agent', {
      code: -32000,
      message: 'Authentication required',
      data: { detail: 'x' },
    });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'auth-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'auth_required',
      15_000,
      'auth_required',
    );
    expect(manager.getInfo(info.threadId)?.resumable).toBe(false);

    await manager.closeThread(info.threadId);
    expect(manager.getInfo(info.threadId)?.archived).toBe(true);
    expect(manager.getInfo(info.threadId)?.resumable).toBe(false);

    const manager2 = makeManager(contentDir, localDir);
    await manager2.init();
    const rehydrated = manager2.listThreads().find((t) => t.threadId === info.threadId);
    expect(rehydrated?.archived).toBe(true);
    expect(rehydrated?.resumable).toBe(false);
  }, 45_000);

  test('an agent that advertises no resume capability leaves its session unresumable', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeAuthenticatingAgentEntry(localDir, 'signin-agent');
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'signin-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'auth_required',
      15_000,
      'auth_required',
    );
    expect(manager.getInfo(info.threadId)?.resumable).toBe(false);

    const signedIn = await manager.authenticateThread(info.threadId, 'test_login');
    expect(signedIn.status).toBe('ready');
    expect(signedIn.resumable).toBe(false);
    expect(manager.getInfo(info.threadId)?.resumable).toBe(false);

    manager.sendPrompt(info.threadId, 'hello');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    await waitUntil(() => !internals(manager).turnActive(info.threadId), 10_000, 'turn ended');

    await manager.closeThread(info.threadId);
    expect(manager.getInfo(info.threadId)?.resumable).toBe(false);

    const manager2 = makeManager(contentDir, localDir);
    await manager2.init();
    const rehydrated = manager2.listThreads().find((t) => t.threadId === info.threadId);
    expect(rehydrated?.archived).toBe(true);
    expect(rehydrated?.resumable).toBe(false);
  }, 45_000);

  test('an agent that advertises resume reports its thread resumable, on disk too', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'resume-agent', { FAKE_CAPS: 'resume' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'resume-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    expect(manager.getInfo(info.threadId)?.resumable).toBe(true);

    manager.sendPrompt(info.threadId, 'hello');
    await waitUntil(() => internals(manager).turnActive(info.threadId), 5_000, 'turn active');
    await waitUntil(() => !internals(manager).turnActive(info.threadId), 10_000, 'turn ended');

    await manager.closeThread(info.threadId);
    expect(manager.getInfo(info.threadId)?.resumable).toBe(true);

    const manager2 = makeManager(contentDir, localDir);
    await manager2.init();
    const rehydrated = manager2.listThreads().find((t) => t.threadId === info.threadId);
    expect(rehydrated?.archived).toBe(true);
    expect(rehydrated?.resumable).toBe(true);
  }, 45_000);

  test('a chat whose prompt failed goes on in its session, also after a retry that fails', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const sessionLog = join(tmp(), 'sessions');
    const agent = { FAKE_CAPS: 'resume', FAKE_SESSION_LOG: sessionLog };
    writeResumableAgentEntry(localDir, 'resume-agent', { ...agent, FAIL_PROMPT: '1' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'resume-agent' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'fail this prompt');
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'error',
      5000,
      'prompt failure',
    );

    writeMarkerGatedAgentEntry(localDir, 'resume-agent', join(tmp(), 'never-written'));
    await expect(manager.retryThread(info.threadId)).rejects.toThrow(/harness not installed/);
    expect(manager.getInfo(info.threadId)?.resumable).toBe(true);

    writeResumableAgentEntry(localDir, 'resume-agent', agent);
    expect((await manager.retryThread(info.threadId)).status).toBe('ready');
    expect(
      readFileSync(sessionLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { method: string }).method),
    ).toEqual(['session/new', 'session/resume']);
  }, 45_000);

  test('an agent that only loads sessions counts as resumable too', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeResumableAgentEntry(localDir, 'load-agent', { FAKE_CAPS: 'load' });
    const manager = makeManager(contentDir, localDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'load-agent' } });
    await manager.subscribe(info.threadId, 0, () => {});
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    expect(manager.getInfo(info.threadId)?.resumable).toBe(true);
  }, 45_000);
});

describe('AcpThreadManager agent presence', () => {
  type Collected = Array<{ seq: number; event: ThreadEvent }>;
  const collect = (into: Collected) => (frame: ThreadServerFrame) => {
    if (frame.op === 'event') into.push({ seq: frame.seq, event: frame.event });
    if (frame.op === 'events') {
      for (const [i, event] of frame.events.entries()) {
        into.push({ seq: frame.fromSeq + i, event });
      }
    }
  };

  interface RecordedPresence {
    key: string;
    entry: {
      icon: string;
      currentDoc: string;
      mode: string;
      displayName: string;
      principalId?: string;
      threadId?: string;
    };
  }

  function recordingBroadcaster(into: RecordedPresence[]): AgentPresenceBroadcaster {
    return {
      setPresence: (key: string, entry: RecordedPresence['entry']) => into.push({ key, entry }),
      clearPresence: () => {},
    } as unknown as AgentPresenceBroadcaster;
  }

  function stubSessionManager(docs: Map<string, Y.Doc>): AgentSessionManager {
    return {
      getSession: async (documentPath: string, agentId: string) => {
        let doc = docs.get(documentPath);
        if (doc === undefined) {
          doc = Object.assign(new Y.Doc(), { name: documentPath });
          docs.set(documentPath, doc);
        }
        return { dc: { document: doc }, origin: { agentId }, agentId };
      },
      closeAllForAgent: async () => {},
      linkPresence: () => {},
    } as unknown as AgentSessionManager;
  }

  test('a turn that writes nothing publishes no presence at all', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeRequestingAgentEntry(
      localDir,
      'chatty-agent',
      `
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } });
  finish();
`,
    );
    const published: RecordedPresence[] = [];
    const manager = makeManager(contentDir, localDir, {
      agentPresenceBroadcaster: recordingBroadcaster(published),
    });

    const info = await manager.createThread({ agent: { source: 'custom', id: 'chatty-agent' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'say hello');
    await waitUntil(() => events.some((e) => e.event.kind === 'turn_ended'), 20_000, 'turn end');
    await manager.closeThread(info.threadId);

    expect(published).toEqual([]);
  }, 45_000);

  test('an ACP fs write publishes presence for that doc, under the agent brand icon', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    writeRequestingAgentEntry(
      localDir,
      'codex-acp',
      `
  const { join } = await import('node:path');
  await request('fs/write_text_file', {
    path: join(process.cwd(), 'notes', 'planted.md'),
    content: '# planted by the agent',
  });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'wrote it' } });
  finish();
`,
    );
    const published: RecordedPresence[] = [];
    const manager = makeManager(contentDir, localDir, {
      agentPresenceBroadcaster: recordingBroadcaster(published),
      sessionManager: stubSessionManager(new Map()),
      localApi: async () => ({
        status: 200,
        bodyText: JSON.stringify({ outcome: 'applied', saved: true, nextStep: 'none' }),
      }),
    });

    const info = await manager.createThread({ agent: { source: 'custom', id: 'codex-acp' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');

    manager.sendPrompt(info.threadId, 'plant a note');
    await waitUntil(() => events.some((e) => e.event.kind === 'turn_ended'), 20_000, 'turn end');

    expect(published).toHaveLength(1);
    expect(followedAgentId({ agentId: published[0]?.key ?? '' }, null)).toBe(
      threadAgentSessionId(info.threadId),
    );
    expect(published[0]?.entry.currentDoc).toBe('notes/planted.md');
    expect(published[0]?.entry.mode).toBe('writing');
    expect(published[0]?.entry.icon).toBe('openai');
    expect(published[0]?.entry.displayName).toBe('Codex');

    await manager.closeThread(info.threadId);
  }, 45_000);

  test("a chat's presence shares one avatar with its own MCP writes and names the person who runs it", async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const owner = 'local-5f0c9a8e-3b1d-4c55-9a6e-2d7b8c1f4e01';
    writeRequestingAgentEntry(
      localDir,
      'codex-acp',
      `
  const { join } = await import('node:path');
  await request('fs/write_text_file', {
    path: join(process.cwd(), 'notes', 'planted.md'),
    content: '# planted by the agent',
  });
  finish();
`,
    );
    const published: RecordedPresence[] = [];
    const steps: string[][] = [];
    const sessionManager = stubSessionManager(new Map());
    vi.spyOn(sessionManager, 'linkPresence').mockImplementation((presenceKey, sessionAgentId) => {
      steps.push(['link', presenceKey, sessionAgentId]);
    });
    const manager = makeManager(contentDir, localDir, {
      agentPresenceBroadcaster: recordingBroadcaster(published),
      sessionManager,
      presenceOwner: owner,
      localApi: async () => {
        steps.push(['write']);
        return {
          status: 200,
          bodyText: JSON.stringify({ outcome: 'applied', saved: true, nextStep: 'none' }),
        };
      },
    });

    const info = await manager.createThread({ agent: { source: 'custom', id: 'codex-acp' } });
    const events: Collected = [];
    await manager.subscribe(info.threadId, 0, collect(events));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'plant a note');
    await waitUntil(() => events.some((e) => e.event.kind === 'turn_ended'), 20_000, 'turn end');

    const headers = {
      [MCP_SESSION_ID_HEADER]: info.threadId,
      [CONNECTION_TYPE_HEADER]: 'desktop_acp_mcp',
    };
    const resolved = resolveActor({ principalId: owner, client: undefined, headers });
    if (resolved.kind !== 'actor') throw new Error(resolved.detail);
    const mcpWrite = { ...brainCaller(owner, headers), writer: resolved.actor };
    expect(published).toHaveLength(1);
    expect(published[0]?.key).toBe(callerPresenceKey(mcpWrite));
    expect(published[0]?.entry).toMatchObject({ principalId: owner, threadId: info.threadId });
    expect(steps).toEqual([
      ['link', published[0]?.key, toBroadcasterKey(threadAgentSessionId(info.threadId))],
      ['write'],
    ]);
    expect(
      followedAgentId(
        { agentId: published[0]?.key ?? '', principalId: owner, threadId: info.threadId },
        owner,
      ),
    ).toBe(threadAgentSessionId(info.threadId));

    await manager.closeThread(info.threadId);
  }, 45_000);
});

function writeCrashingAgentEntry(localDir: string, id: string, stderrLine: string): void {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(agentPath, `process.stderr.write(${JSON.stringify(`${stderrLine}\n`)});\n`);
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath] }]),
  );
}

function writeExitAfterReadyAgentEntry(
  localDir: string,
  id: string,
  stderr: { text: string; terminated: boolean },
  dieFile: string,
): { preExitStderr: string } {
  const payload = stderr.terminated ? `${stderr.text}\n` : stderr.text;
  const preExitStderr = payload.slice(0, -1);
  const finalStderr = payload.slice(-1);
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
import { existsSync } from 'node:fs';
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let stderrWritten = false;
setInterval(() => {
  if (!stderrWritten && existsSync(${JSON.stringify(`${dieFile}.stderr`)})) {
    stderrWritten = true;
    process.stderr.write(${JSON.stringify(preExitStderr)});
  }
  if (existsSync(${JSON.stringify(dieFile)})) {
    process.stderr.write(${JSON.stringify(finalStderr)}, () => process.exit(7));
  }
}, 20);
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
    if (msg.method === 'initialize') {
      write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === 'session/new') {
      write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'quitter-session' } });
    } else if (msg.id !== undefined) {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath] }]),
  );
  return { preExitStderr };
}

function capturingLog(sink: { obj: Record<string, unknown>; msg: string }[]): PinoLogger {
  const record = (obj: unknown, msg?: unknown): void => {
    if (typeof obj === 'string') sink.push({ obj: {}, msg: obj });
    else sink.push({ obj: (obj ?? {}) as Record<string, unknown>, msg: String(msg ?? '') });
  };
  const self = {
    fatal: record,
    error: record,
    warn: record,
    info: record,
    debug: record,
    trace: record,
    child: () => self,
  };
  return self as unknown as PinoLogger;
}

function writeHeldStdioAgentEntry(
  localDir: string,
  id: string,
  mode: 'ready' | 'auth' | 'connect' | 'session-setup' | 'prompt' | 'resume',
  dieFile: string,
  releaseFile: string,
): { diagnostic: string } {
  const diagnostic = 'Fatal: held final diagnostic';
  const stderr = `${diagnostic} https://alice:held-secret@registry.example.test/pkg`;
  const keeper = `
    const { existsSync } = require('node:fs');
    const deadline = Date.now() + 15_000;
    setInterval(() => {
      if (existsSync(${JSON.stringify(releaseFile)}) || Date.now() > deadline) process.exit(0);
    }, 10);
  `;
  const entry = join(localDir, `${id}.mjs`);
  writeFileSync(
    entry,
    `
    import { existsSync, writeFileSync } from 'node:fs';
    import { spawn } from 'node:child_process';
    const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
    setInterval(() => {
      if (!existsSync(${JSON.stringify(dieFile)})) return;
      spawn(process.execPath, ['-e', ${JSON.stringify(keeper)}], {
        detached: true, stdio: ['ignore', 'inherit', 'inherit'],
      }).unref();
      process.stderr.write(${JSON.stringify(stderr)}, () => process.exit(7));
    }, 10);
    let buffer = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\\n')) !== -1) {
        const msg = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (msg.method === 'initialize' && ${JSON.stringify(mode)} === 'connect') {
          writeFileSync(${JSON.stringify(`${dieFile}.request`)}, 'initialize');
        } else if (msg.method === 'initialize') {
          write({ jsonrpc: '2.0', id: msg.id, result: {
            protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } },
            authMethods: [{ id: 'login', name: 'Login' }],
          } });
        } else if (msg.method === 'session/new') {
          if (${JSON.stringify(mode)} === 'session-setup') {
            writeFileSync(${JSON.stringify(`${dieFile}.request`)}, 'session');
          } else if (${JSON.stringify(mode)} === 'auth') {
            write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'sign in' } });
          } else {
            write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'held-session' } });
          }
        } else if (msg.method === 'session/resume' && ${JSON.stringify(mode)} !== 'resume') {
          write({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt' || msg.method === 'session/resume') {
          writeFileSync(${JSON.stringify(`${dieFile}.request`)}, 'prompt');
        }
      }
    });
  `,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [entry] }]),
  );
  return { diagnostic };
}

describe('diagnostic stream lifetime', () => {
  test.each([
    ['npx', 'live'],
    ['npx', 'eof'],
    ['uvx', 'live'],
    ['uvx', 'eof'],
  ] as const)(
    '%s initialize handles %s before process exit',
    async (runtime, mode) => {
      const localDir = tmp();
      const binDir = tmp();
      const rejectFile = join(localDir, 'reject');
      const releaseFile = join(localDir, 'release');
      const requestFile = join(localDir, 'request');
      const diagnostic =
        runtime === 'npx'
          ? 'npm ERR! code ETARGET No matching version with a date before 1970-01-01'
          : 'No solution found when resolving tool dependencies: filtered by `exclude-newer`';
      installNodeFixture(binDir);
      writeExecutable(
        join(binDir, runtime),
        `
          const { existsSync, writeFileSync } = require('node:fs');
          if (process.argv.includes('--version')) { process.stdout.write('1.0.0\\n'); process.exit(0); }
          let request;
          let buffer = '';
          process.stdin.setEncoding('utf8');
          process.stdin.on('data', (chunk) => {
            buffer += chunk;
            const end = buffer.indexOf('\\n');
            if (end === -1) return;
            request = JSON.parse(buffer.slice(0, end));
            writeFileSync(${JSON.stringify(requestFile)}, 'initialize');
          });
          let rejected = false;
          setInterval(() => {
            if (!request || rejected || !existsSync(${JSON.stringify(rejectFile)})) return;
            rejected = true;
            if (${JSON.stringify(mode)} === 'live') {
              process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
                error: { code: -32603, message: 'initialize rejected while alive' } }) + '\\n');
            } else {
              process.stdout.end();
            }
          }, 10);
          setInterval(() => {
            if (existsSync(${JSON.stringify(releaseFile)})) {
              process.stderr.write(${JSON.stringify(diagnostic)}, () => process.exit(7));
            }
          }, 10);
        `,
      );
      const lines: { obj: Record<string, unknown>; msg: string }[] = [];
      const manager = makeManager(tmp(), localDir, {
        log: capturingLog(lines),
        registry: new AcpRegistry({
          localDir,
          log,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                agents: [
                  {
                    id: 'initialize-order',
                    name: 'Initialize order',
                    version: '1.0.0',
                    distribution: {
                      [runtime]: { package: 'initialize-order', env: { PATH: binDir } },
                    },
                  },
                ],
              }),
            ),
        }),
      });
      const info = await manager.createThread({
        agent: { source: 'registry', id: 'initialize-order' },
      });
      await waitUntil(() => existsSync(requestFile), 5000, 'initialize received');
      const child = internals(manager).child(info.threadId);
      if (child?.stdout == null) throw new Error('child stdout missing');
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      let rejectedAt = 0;
      let exitObserved = false;
      let eofBeforeExit = false;
      child.once('exit', () => {
        exitObserved = true;
      });
      child.stdout.once('end', () => {
        eofBeforeExit = !exitObserved;
      });
      child.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('initialize rejected while alive')) {
          rejectedAt = performance.now();
          aliveAtRejection = child.exitCode === null && child.signalCode === null;
        }
      });
      let reportedAt = 0;
      let aliveAtRejection = false;
      const statuses: StatusEvent[] = [];
      await manager.subscribe(info.threadId, 0, (frame) => {
        collectStatuses(statuses)(frame);
        if (statuses.some((event) => event.failure?.reason === 'connect') && reportedAt === 0) {
          reportedAt = performance.now();
        }
      });
      try {
        writeFileSync(rejectFile, 'reject');
        await waitUntil(
          () => lines.some((line) => line.msg === '[acp-threads] initialize failed'),
          5000,
          'initialize failure',
        );
        if (mode === 'eof') writeFileSync(releaseFile, 'release');
        await waitUntil(
          () => statuses.some((event) => event.failure?.reason === 'connect'),
          5000,
          'connect failure',
        );
        const failure = statuses.find((event) => event.failure?.reason === 'connect')?.failure;
        if (mode === 'live') {
          expect(rejectedAt).toBeGreaterThan(0);
          expect(reportedAt - rejectedAt).toBeLessThan(700);
          expect(aliveAtRejection).toBe(true);
          expect(failure?.agentMessage).toContain('initialize rejected while alive');
        } else {
          expect(eofBeforeExit).toBe(true);
          expect(failure?.agentMessage).toContain('release-date policy');
          expect(failure?.machineDetail).toContain(diagnostic);
        }
      } finally {
        writeFileSync(releaseFile, 'release');
        await closed;
      }
    },
    30_000,
  );

  test.each(['exit', 'retry'] as const)(
    '%s retires an outstanding sign-in consent',
    async (action) => {
      const localDir = tmp();
      const binDir = tmp();
      writeAuthenticatingAgentEntry(localDir, 'consent-agent');
      const agentPath = join(localDir, 'consent-agent.mjs');
      installNodeFixture(binDir);
      writeExecutable(
        join(binDir, 'npx'),
        `
        if (process.argv.includes('--version')) process.stdout.write('1.0.0\\n');
        else void import(${JSON.stringify(pathToFileURL(agentPath).href)});
      `,
      );
      let bridgeLoadable = true;
      const manager = makeManager(tmp(), localDir, {
        registry: new AcpRegistry({
          localDir,
          log,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                agents: [
                  {
                    id: 'pi-acp',
                    name: 'Pi',
                    version: '1.0.0',
                    distribution: { npx: { package: '@fake/pi', env: { PATH: binDir } } },
                  },
                ],
              }),
            ),
        }),
        probePiAcpBridge: (cwd) => ({
          project: 'ready',
          cwd,
          canonicalCwd: cwd,
          bridgePath: join(cwd, 'bridge.ts'),
          trustPath: join(cwd, 'trust.json'),
          bridge: 'absent',
          trust: 'untrusted',
          bridgeLoadable,
          otherExtensions: [],
        }),
        ensurePiAcpBridge: () => {
          throw new Error('retired consent must not provision');
        },
      });
      const info = await manager.createThread({ agent: { source: 'registry', id: 'pi-acp' } });
      const events: ThreadEvent[] = [];
      const collect = (frame: ThreadServerFrame) => {
        if (frame.op === 'event') events.push(frame.event);
        if (frame.op === 'events') events.push(...frame.events);
      };
      await manager.subscribe(info.threadId, 0, collect);
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'auth_required',
        15_000,
        'sign-in',
      );
      bridgeLoadable = false;
      let settled = false;
      const authentication = manager
        .authenticateThread(info.threadId, 'test_login')
        .finally(() => {
          settled = true;
        })
        .catch(() => undefined);
      await waitUntil(
        () => events.some((event) => event.kind === 'pi_bridge_consent_request'),
        5000,
        'consent',
      );
      const request = events.find((event) => event.kind === 'pi_bridge_consent_request');
      if (request?.kind !== 'pi_bridge_consent_request') throw new Error('consent missing');
      bridgeLoadable = true;
      if (action === 'exit') {
        const child = internals(manager).child(info.threadId);
        if (child == null) throw new Error('child missing');
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        child.kill('SIGKILL');
        await exited;
      } else {
        writeRequestingAgentEntry(localDir, 'consent-agent', 'finish();');
        await manager.retryThread(info.threadId);
      }
      await waitUntil(() => settled, 1000, 'authentication settlement');
      await authentication;
      manager.respondPiBridgeConsent(info.threadId, request.requestId, { kind: 'granted' });
      const replay: ThreadEvent[] = [];
      await manager.subscribe(info.threadId, 0, (frame) => {
        if (frame.op === 'event') replay.push(frame.event);
        if (frame.op === 'events') replay.push(...frame.events);
      });
      expect(
        replay.some(
          (event) =>
            event.kind === 'pi_bridge_consent_resolved' &&
            event.requestId === request.requestId &&
            event.decision === 'granted',
        ),
      ).toBe(false);
    },
    30_000,
  );

  test('a live agent prompt rejection reports without waiting for process closure', async () => {
    const localDir = tmp();
    writeRequestingAgentEntry(
      localDir,
      'live-rejection',
      `
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'invalid prompt' } });
    `,
    );
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'live-rejection' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    const child = internals(manager).child(info.threadId);
    if (child == null) throw new Error('child missing');
    const statuses: StatusEvent[] = [];
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    let rejectedAt = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('invalid prompt')) rejectedAt = performance.now();
    });
    let reportedAt = 0;
    await manager.subscribe(info.threadId, 0, (frame) => {
      const batch =
        frame.op === 'events' ? frame.events : frame.op === 'event' ? [frame.event] : [];
      if (batch.some((event) => event.kind === 'status' && event.failure?.reason === 'prompt'))
        reportedAt = performance.now();
    });
    manager.sendPrompt(info.threadId, 'reject');
    await waitUntil(
      () => statuses.some((event) => event.failure?.reason === 'prompt'),
      5000,
      'prompt rejection',
    );
    expect(rejectedAt).toBeGreaterThan(0);
    expect(reportedAt - rejectedAt).toBeLessThan(700);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(
      statuses.find((event) => event.failure?.reason === 'prompt')?.failure?.agentMessage,
    ).toBe('invalid prompt');
  }, 30_000);

  test.each(['connect', 'session-setup', 'prompt'] as const)(
    '%s failure waits for held unterminated stderr and is the only failure reported',
    async (mode) => {
      const localDir = tmp();
      const id = 'held-agent';
      const dieFile = join(localDir, 'die');
      const releaseFile = join(localDir, 'release-stdio');
      const fixture = writeHeldStdioAgentEntry(localDir, id, mode, dieFile, releaseFile);
      const manager = makeManager(tmp(), localDir);
      const info = await manager.createThread({ agent: { source: 'custom', id } });
      const statuses: StatusEvent[] = [];
      await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
      if (mode === 'prompt') {
        await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 5000, 'ready');
        manager.sendPrompt(info.threadId, 'crash');
      }
      await waitUntil(() => existsSync(`${dieFile}.request`), 5000, 'request received');
      const child = internals(manager).child(info.threadId);
      if (child?.stderr == null || child.stdout == null) throw new Error('stdio missing');
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      try {
        child.stderr.pause();
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        writeFileSync(dieFile, 'exit');
        await exited;
        child.stdout.destroy();
        await new Promise<void>((resolve) => setImmediate(resolve));
        child.stderr.resume();
        writeFileSync(releaseFile, 'release');
        await closed;
        await waitUntil(
          () => statuses.some((event) => event.failure?.reason === mode),
          5000,
          'typed failure',
        );
        const detail = statuses.find((event) => event.failure?.reason === mode)?.failure
          ?.machineDetail;
        expect(detail).toContain(fixture.diagnostic);
        expect(detail).not.toContain('held-secret');
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(
          statuses.flatMap((event) => (event.failure === undefined ? [] : [event.failure.reason])),
        ).toEqual([mode]);
      } finally {
        child.stderr.resume();
        writeFileSync(releaseFile, 'release');
        await closed;
      }
    },
    20_000,
  );

  test('a resume closed before its agent spawns starts no agent', async () => {
    const localDir = tmp();
    const id = 'resume-after-close';
    const pidFile = join(localDir, 'resumed-pid');
    const RESUMED_AGENT_SELF_EXIT_MS = 30_000;
    writeResumableAgentEntry(localDir, id, { FAKE_CAPS: 'resume' });
    const release = Promise.withResolvers<string | null>();
    const entered = Promise.withResolvers<void>();
    let hold = false;
    const manager = makeManager(tmp(), localDir, {
      resolveLoginShellPath: async () => {
        if (!hold) return null;
        entered.resolve();
        return release.promise;
      },
    });
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 5000, 'ready');
    manager.sendPrompt(info.threadId, 'retain history');
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 5000, 'prompt');
    await manager.closeThread(info.threadId);
    writeFileSync(
      join(localDir, `${id}.mjs`),
      `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setTimeout(() => process.exit(0), ${RESUMED_AGENT_SELF_EXIT_MS});
      process.stdin.once('data', (chunk) => {
        const msg = JSON.parse(chunk.toString());
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id,
          error: { code: -32603, message: 'resume initialization refused' } }) + '\\n');
      });
      `,
    );
    hold = true;
    const resumed = manager.resumeThread(info.threadId).catch((error: unknown) => error);
    await entered.promise;
    await manager.closeThread(info.threadId);
    expect(manager.getInfo(info.threadId)?.archived).toBe(true);
    release.resolve(null);
    expect(await resumed).toMatchObject({
      code: 'not-ready',
      message: 'thread closed during resume',
    });
    expect(existsSync(pidFile)).toBe(false);
    const replay: ThreadEvent[] = [];
    await manager.subscribe(info.threadId, 0, (frame) => {
      if (frame.op === 'event') replay.push(frame.event);
      if (frame.op === 'events') replay.push(...frame.events);
    });
    expect(replay.at(-1)).toMatchObject({ kind: 'status', detail: 'thread closed' });
  }, 15_000);

  test('a resume closed before its agent spawns can be resumed again', async () => {
    const localDir = tmp();
    const id = 'resume-again-after-close';
    writeResumableAgentEntry(localDir, id, { FAKE_CAPS: 'resume' });
    const release = Promise.withResolvers<string | null>();
    const entered = Promise.withResolvers<void>();
    let hold = false;
    const manager = makeManager(tmp(), localDir, {
      resolveLoginShellPath: async () => {
        if (!hold) return null;
        entered.resolve();
        return release.promise;
      },
    });
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 5000, 'ready');
    manager.sendPrompt(info.threadId, 'retain history');
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 5000, 'prompt');
    await manager.closeThread(info.threadId);

    hold = true;
    const cancelled = manager.resumeThread(info.threadId).catch((error: unknown) => error);
    await entered.promise;
    await manager.closeThread(info.threadId);
    hold = false;
    release.resolve(null);
    expect(await cancelled).toMatchObject({
      code: 'not-ready',
      message: 'thread closed during resume',
    });

    expect((await manager.resumeThread(info.threadId)).status).toBe('ready');
  }, 15_000);

  test.each(['prompt', 'resume'] as const)(
    'closing during %s diagnostics keeps thread closed last in replayed history',
    async (mode) => {
      const localDir = tmp();
      const id = 'close-during-drain';
      const dieFile = join(localDir, 'die');
      const releaseFile = join(localDir, 'release-stdio');
      writeResumableAgentEntry(localDir, id, { FAKE_CAPS: 'resume' });
      const lines: { obj: Record<string, unknown>; msg: string }[] = [];
      const manager = makeManager(tmp(), localDir, { log: capturingLog(lines) });
      await manager.init();
      const info = await manager.createThread({ agent: { source: 'custom', id } });
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 5000, 'ready');
      manager.sendPrompt(info.threadId, 'retain history');
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'ready',
        5000,
        'prompt complete',
      );
      await manager.closeThread(info.threadId);
      const fixture = writeHeldStdioAgentEntry(localDir, id, mode, dieFile, releaseFile);
      const resumed = manager.resumeThread(info.threadId).catch((error: unknown) => error);
      if (mode === 'prompt') {
        await resumed;
        manager.sendPrompt(info.threadId, 'crash');
      }
      await waitUntil(() => existsSync(`${dieFile}.request`), 5000, 'prompt received');
      const child = internals(manager).child(info.threadId);
      if (child?.stdout == null) throw new Error('child stdout missing');
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      const events: ThreadEvent[] = [];
      await manager.subscribe(
        info.threadId,
        manager.getInfo(info.threadId)?.lastSeq ?? 0,
        (frame) => {
          if (frame.op === 'event') events.push(frame.event);
          if (frame.op === 'events') events.push(...frame.events);
        },
      );
      try {
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        writeFileSync(dieFile, 'exit');
        await exited;
        child.stdout.destroy();
        if (mode === 'prompt') {
          await waitUntil(
            () => events.some((event) => event.kind === 'turn_ended'),
            5000,
            'prompt rejected',
          );
        } else {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        await manager.closeThread(info.threadId);
        expect(manager.getInfo(info.threadId)?.archived).toBe(true);
        writeFileSync(releaseFile, 'release');
        await closed;
        await resumed;
        await new Promise<void>((resolve) => setImmediate(resolve));
        const replay: StatusEvent[] = [];
        await manager.subscribe(info.threadId, 0, collectStatuses(replay));
        expect(replay.some((event) => event.detail === 'thread closed')).toBe(true);
        expect(replay.at(-1)?.detail).toBe('thread closed');
        expect(manager.getInfo(info.threadId)?.status).toBe('exited');
        const suppressed = lines.find(
          (line) =>
            line.obj.suppressed === true &&
            line.obj.reason === (mode === 'prompt' ? 'prompt' : 'connect'),
        );
        expect(suppressed?.obj.threadId).toBe(info.threadId);
        expect(suppressed?.obj.machineDetail).toContain(fixture.diagnostic);
        expect(JSON.stringify(suppressed)).not.toContain('held-secret');
      } finally {
        writeFileSync(releaseFile, 'release');
        await closed;
      }
    },
    20_000,
  );

  test('an exited agent reports within the drain bound while a descendant holds stdio', async () => {
    const localDir = tmp();
    const id = 'held-agent';
    const dieFile = join(localDir, 'die');
    const releaseFile = join(localDir, 'release-stdio');
    writeHeldStdioAgentEntry(localDir, id, 'ready', dieFile, releaseFile);
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id } });
    const statuses: StatusEvent[] = [];
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 5000, 'ready');
    const child = internals(manager).child(info.threadId);
    if (child == null) throw new Error('child missing');
    let didClose = false;
    const closed = new Promise<void>((resolve) =>
      child.once('close', () => {
        didClose = true;
        resolve();
      }),
    );
    try {
      writeFileSync(dieFile, 'exit');
      await waitUntil(
        () => statuses.some((event) => event.detail === 'agent exited (7)'),
        3000,
        'bounded exit',
      );
      expect(didClose).toBe(false);
      expect(internals(manager).child(info.threadId)).toBeNull();
    } finally {
      writeFileSync(releaseFile, 'release');
      await closed;
    }
  }, 20_000);

  test('an agent that dies while waiting for sign-in reports the crash', async () => {
    const localDir = tmp();
    const id = 'held-agent';
    const dieFile = join(localDir, 'die');
    const releaseFile = join(localDir, 'release-stdio');
    writeHeldStdioAgentEntry(localDir, id, 'auth', dieFile, releaseFile);
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id } });
    const statuses: StatusEvent[] = [];
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'auth_required',
      5000,
      'sign in',
    );
    const child = internals(manager).child(info.threadId);
    if (child == null) throw new Error('child missing');
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    try {
      writeFileSync(dieFile, 'exit');
      writeFileSync(releaseFile, 'release');
      await waitUntil(
        () => statuses.some((event) => event.failure?.reason === 'exited'),
        5000,
        'the crash to be reported',
      );
      expect(statuses.find((event) => event.failure?.reason === 'exited')?.failure).toMatchObject({
        exit: { exitCode: 7, signal: null },
      });
      expect(
        statuses.flatMap((event) => (event.failure === undefined ? [] : [event.failure.reason])),
      ).toEqual(['auth-required', 'exited']);
    } finally {
      writeFileSync(releaseFile, 'release');
      await closed;
    }
  }, 20_000);

  test.each(['eof-first', 'exit-first'] as const)(
    'an agent that dies during a sign-in ends exited with one crash card when %s',
    async (order) => {
      const localDir = tmp();
      const id = 'held-agent';
      const dieFile = join(localDir, 'die');
      const releaseFile = join(localDir, 'release-stdio');
      writeHeldStdioAgentEntry(localDir, id, 'auth', dieFile, releaseFile);
      const manager = makeManager(tmp(), localDir);
      const info = await manager.createThread({ agent: { source: 'custom', id } });
      const statuses: StatusEvent[] = [];
      await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'auth_required',
        5000,
        'sign in',
      );
      const child = internals(manager).child(info.threadId);
      if (child?.stdout == null) throw new Error('child stdout missing');
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      try {
        const signIn = manager
          .authenticateThread(info.threadId, 'login')
          .catch((error: unknown) => error);
        await waitUntil(
          () => manager.getInfo(info.threadId)?.status === 'authenticating',
          5000,
          'signing in',
        );
        if (order === 'eof-first') {
          child.stdout.destroy();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        writeFileSync(dieFile, 'exit');
        await exited;
        writeFileSync(releaseFile, 'release');
        await closed;
        expect(await signIn).toMatchObject({ code: 'agent-exited' });
        await waitUntil(
          () => statuses.some((event) => event.failure?.reason === 'exited'),
          5000,
          'the crash to be reported',
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(
          statuses.flatMap((event) => (event.failure === undefined ? [] : [event.failure.reason])),
        ).toEqual(['auth-required', 'exited']);
        expect(manager.getInfo(info.threadId)?.status).toBe('exited');
      } finally {
        writeFileSync(releaseFile, 'release');
        await closed;
      }
    },
    20_000,
  );

  test('a drained old exit cannot replace the ready status or handle of a retried agent', async () => {
    const localDir = tmp();
    const id = 'held-agent';
    const dieFile = join(localDir, 'die');
    const releaseFile = join(localDir, 'release-stdio');
    writeHeldStdioAgentEntry(localDir, id, 'auth', dieFile, releaseFile);
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id } });
    const statuses: StatusEvent[] = [];
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'auth_required',
      5000,
      'sign in',
    );
    const original = internals(manager).child(info.threadId);
    if (original == null) throw new Error('child missing');
    const closed = new Promise<void>((resolve) => original.once('close', () => resolve()));
    try {
      const exited = new Promise<void>((resolve) => original.once('exit', () => resolve()));
      writeFileSync(dieFile, 'exit');
      await exited;
      await expect(manager.authenticateThread(info.threadId, 'login')).rejects.toMatchObject({
        code: 'agent-exited',
        message: expect.stringContaining('is no longer running'),
      });
      writeRequestingAgentEntry(localDir, id, 'finish();');
      expect((await manager.retryThread(info.threadId)).status).toBe('ready');
      const replacement = internals(manager).child(info.threadId);
      expect(replacement).toBeTruthy();
      expect(replacement).not.toBe(original);
      const retryHistory: StatusEvent[] = [];
      await manager.subscribe(info.threadId, 0, collectStatuses(retryHistory));
      const afterRetry = retryHistory.length;
      writeFileSync(releaseFile, 'release');
      await closed;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(manager.getInfo(info.threadId)?.status).toBe('ready');
      expect(internals(manager).child(info.threadId)).toBe(replacement);
      const drainedHistory: StatusEvent[] = [];
      await manager.subscribe(info.threadId, 0, collectStatuses(drainedHistory));
      expect(drainedHistory.slice(afterRetry).some((event) => event.status === 'exited')).toBe(
        false,
      );
    } finally {
      writeFileSync(releaseFile, 'release');
      await closed;
    }
  }, 20_000);
});

describe('agent failures reach the server log', () => {
  test('an agent that dies before the handshake logs its last words', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    writeCrashingAgentEntry(
      localDir,
      'crasher',
      'dyld[5034]: Library not loaded: libicui18n.74.dylib',
    );

    const manager = makeManager(contentDir, localDir, { log: capturingLog(lines) });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'crasher' } });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'error',
      15_000,
      'the thread to fail',
    );

    const failureLine = lines.find((l) => l.msg.includes('thread failure status'));
    expect(failureLine).toBeDefined();
    expect(String(failureLine?.obj.detail)).not.toContain('libicui18n.74.dylib');
    expect(String(failureLine?.obj.machineDetail)).toContain('libicui18n.74.dylib');
  }, 30_000);

  test.each(['terminated', 'unterminated'] as const)(
    'an agent that dies after going ready preserves redacted %s stderr in the transcript and logs a bounded exit',
    async (shape) => {
      const contentDir = tmp();
      const localDir = tmp();
      const lines: { obj: Record<string, unknown>; msg: string }[] = [];
      const dieFile = join(localDir, 'die-now');
      const stderr = [
        ...Array.from({ length: 39 }, () => 'x'.repeat(480)),
        'agent ran out of memory https://alice:fixture-exit-secret@registry.example.test/pkg',
      ].join('\n');
      const { preExitStderr } = writeExitAfterReadyAgentEntry(
        localDir,
        'quitter',
        { text: stderr, terminated: shape === 'terminated' },
        dieFile,
      );

      const manager = makeManager(contentDir, localDir, { log: capturingLog(lines) });
      const info = await manager.createThread({ agent: { source: 'custom', id: 'quitter' } });
      const statuses: StatusEvent[] = [];
      await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'ready',
        15_000,
        'the agent to go ready',
      );
      const child = internals(manager).child(info.threadId);
      if (child?.stderr == null) throw new Error('agent stderr is unavailable');
      let observedStderr = '';
      child.stderr.on('data', (chunk: string) => {
        observedStderr += chunk;
      });
      writeFileSync(`${dieFile}.stderr`, 'write');
      await waitUntil(
        () => observedStderr.includes(preExitStderr),
        5000,
        'parent receives crash stderr',
      );
      child.stderr.pause();
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      writeFileSync(dieFile, 'now');
      await exited;
      expect(internals(manager).child(info.threadId)).toBeNull();
      child.stderr.resume();
      await waitUntil(
        () => lines.some((line) => line.msg.includes('agent exited unexpectedly')),
        15_000,
        'the agent process exit to be logged',
      );

      await waitUntil(
        () =>
          statuses.some(
            (event) => event.status === 'exited' && event.detail?.startsWith('agent exited (7)'),
          ),
        5000,
        'the process exit status detail',
      );
      const exitEvent = statuses.find(
        (event) => event.status === 'exited' && event.detail?.startsWith('agent exited (7)'),
      );
      expect(exitEvent?.detail).toBe('agent exited (7)');
      expect(exitEvent?.failure?.reason).toBe('exited');
      expect(exitEvent?.failure?.agentMessage).toBeUndefined();
      expect(exitEvent?.failure?.exit).toEqual({
        exitCode: 7,
        signal: null,
        cause: 'out-of-memory',
      });
      expect(exitEvent?.failure?.machineDetail).toContain('ran out of memory');
      expect(exitEvent?.failure?.machineDetail).not.toContain('fixture-exit-secret');
      expect(exitEvent?.failure?.machineDetail?.length).toBeLessThanOrEqual(16_000);
      const exitLine = lines.find((l) => l.msg.includes('agent exited unexpectedly'));
      expect(exitLine).toBeDefined();
      expect(exitLine?.obj.code).toBe(7);
      expect(exitLine?.obj.kind).toBe('process-exit');
      expect(exitLine?.obj).not.toHaveProperty('machineDetail');
      expect(JSON.stringify(exitLine)).not.toContain('ran out of memory');
      expect(JSON.stringify(exitLine)).not.toContain('fixture-exit-secret');
    },
    30_000,
  );

  test.skipIf(process.platform === 'win32')(
    'an agent that exits right after answering a prompt, while the server is busy, still reports its crash',
    async () => {
      const contentDir = tmp();
      const localDir = tmp();
      const answerFile = join(localDir, 'answer-now');
      const answeredFile = join(localDir, 'answered');
      const agentPath = join(localDir, 'answer-then-exit-agent.mjs');
      writeFileSync(
        agentPath,
        `
const { existsSync, writeFileSync } = process.getBuiltinModule('node:fs');
const write = (msg, done) => process.stdout.write(JSON.stringify(msg) + '\\n', done);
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
    if (msg.method === 'initialize') {
      write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === 'session/new') {
      write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } });
    } else if (msg.method === 'session/prompt') {
      write({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 's1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working.' } },
        },
      });
      const poll = setInterval(() => {
        if (!existsSync(${JSON.stringify(answerFile)})) return;
        clearInterval(poll);
        write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }, () => {
          writeFileSync(${JSON.stringify(answeredFile)}, String(process.pid));
          process.exit(7);
        });
      }, 2);
    } else if (msg.id !== undefined && msg.method !== undefined) {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`,
      );
      writeFileSync(
        join(localDir, 'acp-agents.json'),
        JSON.stringify([
          { id: 'answer-then-exit', name: 'Answer Then Exit', command: 'node', args: [agentPath] },
        ]),
      );
      const manager = makeManager(contentDir, localDir);
      const info = await manager.createThread({
        agent: { source: 'custom', id: 'answer-then-exit' },
      });
      const kinds: string[] = [];
      const turnEndReasons: string[] = [];
      const statuses: StatusEvent[] = [];
      await manager.subscribe(info.threadId, 0, (frame) => {
        const events =
          frame.op === 'event' ? [frame.event] : frame.op === 'events' ? frame.events : [];
        for (const event of events) {
          kinds.push(event.kind);
          if (event.kind === 'turn_ended') turnEndReasons.push(event.stopReason);
        }
        collectStatuses(statuses)(frame);
      });
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'ready',
        15_000,
        'the agent to go ready',
      );
      manager.sendPrompt(info.threadId, 'Answer, then quit');
      await waitUntil(
        () => kinds.includes('session_update'),
        15_000,
        'the agent to receive the prompt',
      );

      writeFileSync(answerFile, 'now');
      const busyUntil = Math.min(realNow() + 10_000, testDeadline);
      const exitedUnreaped = (): boolean => {
        const remainingMs = busyUntil - realNow();
        if (remainingMs <= 0 || !existsSync(answeredFile)) return false;
        const pid = readFileSync(answeredFile, 'utf8');
        if (!/^\d+$/.test(pid)) return false;
        const ps = spawnSync('ps', ['-o', 'stat=', '-p', pid], {
          encoding: 'utf8',
          timeout: Math.ceil(remainingMs),
        });
        if (ps.error !== undefined) {
          throw new Error(`ps could not read process ${pid}: ${ps.error.message}`);
        }
        if (ps.status !== 0 && ps.stderr.trim() !== '') {
          throw new Error(
            `ps could not read process ${pid}: exit ${ps.status} ${ps.stderr.trim()}`,
          );
        }
        return ps.status === 0 && ps.stdout.trimStart().startsWith('Z');
      };
      let unreaped = exitedUnreaped();
      while (!unreaped && realNow() < busyUntil) {
        sleepSyncMs(5);
        unreaped = exitedUnreaped();
      }
      expect(unreaped).toBe(true);

      await waitUntil(
        () => statuses.some((event) => event.detail?.startsWith('agent exited (7)') === true),
        15_000,
        'the agent exit to be reported',
      );
      const exit = statuses.find((event) => event.detail?.startsWith('agent exited (7)') === true);
      expect(turnEndReasons).toEqual(['end_turn']);
      expect(exit?.status).toBe('exited');
      expect(exit?.failure?.reason).toBe('exited');
      expect(exit?.failure?.exit?.exitCode).toBe(7);
    },
    30_000,
  );

  async function crashMidTurn(exitStatement: string): Promise<{
    exits: { code: unknown; signal: unknown }[];
    failureReasons: (string | undefined)[];
  }> {
    const contentDir = tmp();
    const localDir = tmp();
    const dieFile = join(localDir, 'die-now');
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    writeRequestingAgentEntry(
      localDir,
      'mid-turn-crasher',
      `
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working.' } });
  const fs = await import('node:fs');
  while (!fs.existsSync(${JSON.stringify(dieFile)})) {
    await new Promise((r) => setTimeout(r, 20));
  }
  ${exitStatement};
`,
    );
    const manager = makeManager(contentDir, localDir, { log: capturingLog(lines) });
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'mid-turn-crasher' },
    });
    const kinds: string[] = [];
    const statuses: StatusEvent[] = [];
    await manager.subscribe(info.threadId, 0, (frame) => {
      const events =
        frame.op === 'event' ? [frame.event] : frame.op === 'events' ? frame.events : [];
      for (const event of events) kinds.push(event.kind);
      collectStatuses(statuses)(frame);
    });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      15_000,
      'the agent to go ready',
    );
    manager.sendPrompt(info.threadId, 'Start, then crash');
    await waitUntil(() => kinds.includes('session_update'), 15_000, 'the agent to start the turn');

    writeFileSync(dieFile, 'now');
    await waitUntil(
      () => statuses.some((event) => event.failure?.reason === 'prompt'),
      15_000,
      'the failed prompt to be reported',
    );
    const exitLines = () => lines.filter((line) => line.obj.kind === 'process-exit');
    await waitUntil(() => exitLines().length > 0, 5_000, 'the agent process exit to be logged');

    const history: StatusEvent[] = [];
    await manager.subscribe(info.threadId, 0, collectStatuses(history));
    return {
      exits: exitLines().map((line) => ({ code: line.obj.code, signal: line.obj.signal })),
      failureReasons: history
        .filter((event) => event.failure !== undefined)
        .map((event) => event.failure?.reason),
    };
  }

  test('an agent that exits with a code while a turn runs logs that exit once', async () => {
    const { exits, failureReasons } = await crashMidTurn('process.exit(7)');
    expect(exits).toEqual([{ code: 7, signal: null }]);
    expect(failureReasons).toEqual(['prompt']);
  }, 30_000);

  test.skipIf(process.platform === 'win32')(
    'an agent killed by a signal while a turn runs logs that exit once',
    async () => {
      const { exits, failureReasons } = await crashMidTurn("process.kill(process.pid, 'SIGKILL')");
      expect(exits).toEqual([{ code: null, signal: 'SIGKILL' }]);
      expect(failureReasons).toEqual(['prompt']);
    },
    30_000,
  );
});

const CODEX_WARNING_TEXT = codexFixture.candidates.find((c) => c.name === 'warning-skills-budget')
  ?.update.content.text as string;
const CODEX_NEIGHBOR_TEXTS = [
  codexFixture.neighbors.contextCompacted.update.content.text,
  codexFixture.neighbors.turnError.update.content.text,
] as const;

function codexLegacyTurnTexts(): string[] {
  const [compacted, turnError] = CODEX_NEIGHBOR_TEXTS;
  return [compacted, compacted, turnError, CODEX_WARNING_TEXT, turnError, compacted, turnError];
}

function agentTextUpdate(text: string): unknown {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } };
}

function writeRegistryAgentShims(binDir: string, updates: readonly unknown[]): void {
  const agentPath = join(binDir, 'agent.mjs');
  writeFileSync(
    agentPath,
    `
const write = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const UPDATES = ${JSON.stringify(updates)};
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
    const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
    if (msg.method === 'initialize') {
      reply({ protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 'sess-fixed' });
    } else if (msg.method === 'session/prompt') {
      const burst = UPDATES.map((update) =>
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'sess-fixed', update },
        }),
      ).join('\\n');
      process.stdout.write(burst + '\\n');
      reply({ stopReason: 'end_turn' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`,
  );
  writeFileSync(join(binDir, 'npx'), `#!/bin/sh\nexec "${process.execPath}" "${agentPath}"\n`, {
    mode: 0o755,
  });
  writeFileSync(
    join(binDir, 'node'),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v${process.versions.node}; exit 0; fi\nexec "${process.execPath}" "$@"\n`,
    { mode: 0o755 },
  );
}

function registryManagerFor(
  agentId: string,
  contentDir: string,
  localDir: string,
  binDir: string,
  extra?: Parameters<typeof makeManager>[2],
): AcpThreadManager {
  const manifest = {
    id: agentId,
    name: agentId,
    version: '1.6.2',
    distribution: { npx: { package: `@fake/${agentId}`, env: { PATH: binDir } } },
  };
  return makeManager(contentDir, localDir, {
    registry: new AcpRegistry({
      localDir,
      log,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ agents: [manifest] }), {
          status: 200,
        })) as unknown as typeof fetch,
    }),
    ...extra,
  });
}

describe.skipIf(process.platform === 'win32')('Codex legacy warning event boundaries', () => {
  type Retained = { seq: number; event: ThreadEvent };

  const collectAll =
    (into: Retained[]) =>
    (frame: ThreadServerFrame): void => {
      if (frame.op === 'event') into.push({ seq: frame.seq, event: frame.event });
      if (frame.op === 'events') {
        for (const [i, event] of frame.events.entries()) {
          into.push({ seq: frame.fromSeq + i, event });
        }
      }
    };

  const messageTexts = (retained: Retained[]): string[] =>
    retained
      .map((r) => r.event)
      .filter((e) => e.kind === 'session_update')
      .map((e) => (e as { update: Record<string, unknown> }).update)
      .filter((u) => u.sessionUpdate === 'agent_message_chunk')
      .map((u) => (u.content as { text: string }).text);

  async function runTurn(
    agentId: string,
    contentDir: string,
    localDir: string,
    binDir: string,
  ): Promise<{ manager: AcpThreadManager; threadId: string; retained: Retained[] }> {
    writeRegistryAgentShims(binDir, codexLegacyTurnTexts().map(agentTextUpdate));
    const manager = registryManagerFor(agentId, contentDir, localDir, binDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'ready',
      15_000,
      'agent ready',
    );
    manager.sendPrompt(info.threadId, 'go');
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'turn ended');
    const retained: Retained[] = [];
    await manager.subscribe(info.threadId, 0, collectAll(retained));
    return { manager, threadId: info.threadId, retained };
  }

  test('a registry Codex warning is retained as its own event, never merged', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const { retained } = await runTurn('codex-acp', contentDir, localDir, tmp());
    const texts = messageTexts(retained);

    expect(texts.filter((t) => t === CODEX_WARNING_TEXT)).toHaveLength(1);
    expect(texts.filter((t) => t !== CODEX_WARNING_TEXT && t.includes(CODEX_WARNING_TEXT))).toEqual(
      [],
    );
  }, 45_000);

  test('the retained log keeps the producer bytes, kinds, and order intact', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const { retained } = await runTurn('codex-acp', contentDir, localDir, tmp());

    expect(messageTexts(retained).join('')).toBe(codexLegacyTurnTexts().join(''));
    expect(retained.map((r) => r.event.kind)).not.toContain('agent_notice');
    expect(retained.map((r) => r.seq)).toEqual(retained.map((_, i) => i));
  }, 45_000);

  test('ordinary no-ID chrome around the warning still coalesces', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const { retained } = await runTurn('codex-acp', contentDir, localDir, tmp());
    const texts = messageTexts(retained);

    expect(texts.length).toBeLessThan(codexLegacyTurnTexts().length);
    expect(
      texts.some((t) => t !== CODEX_WARNING_TEXT && t.length > CODEX_NEIGHBOR_TEXTS[0].length),
    ).toBe(true);
  }, 45_000);

  test('the same envelope from another registry agent is coalesced as before', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const { retained } = await runTurn('claude-acp', contentDir, localDir, tmp());
    const texts = messageTexts(retained);

    expect(texts).not.toContain(CODEX_WARNING_TEXT);
    expect(texts.filter((t) => t.includes(CODEX_WARNING_TEXT))).toHaveLength(1);
    expect(texts.join('')).toBe(codexLegacyTurnTexts().join(''));
  }, 45_000);

  test('the warning occupies one NDJSON line at its own seq', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const { manager, threadId, retained } = await runTurn('codex-acp', contentDir, localDir, tmp());
    await manager.closeThread(threadId);

    const lines = readFileSync(join(localDir, 'threads', `${threadId}.ndjson`), 'utf8')
      .split('\n')
      .filter((line) => line !== '');
    const warningLines = lines.filter(
      (line) => messageTexts([{ seq: 0, event: JSON.parse(line) }])[0] === CODEX_WARNING_TEXT,
    );

    expect(warningLines).toHaveLength(1);
    expect(lines.indexOf(warningLines[0])).toBe(
      retained.find((r) => messageTexts([r])[0] === CODEX_WARNING_TEXT)?.seq,
    );
  }, 45_000);

  test('a persisted warning replays with the same bytes, kind, and position', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const binDir = tmp();
    const { manager, threadId, retained } = await runTurn(
      'codex-acp',
      contentDir,
      localDir,
      binDir,
    );
    const live = retained.map((r) => r.event);
    await manager.closeThread(threadId);

    const reopened = registryManagerFor('codex-acp', contentDir, localDir, binDir);
    await reopened.init();
    const replayed: Retained[] = [];
    await reopened.subscribe(threadId, 0, collectAll(replayed));

    const warningSeq = (rows: Retained[]): number[] =>
      rows.filter((r) => messageTexts([r])[0] === CODEX_WARNING_TEXT).map((r) => r.seq);

    expect(messageTexts(replayed)).toEqual(messageTexts(retained));
    expect(replayed.map((r) => r.event.kind).slice(0, live.length)).toEqual(
      live.map((e) => e.kind),
    );
    expect(warningSeq(replayed)).toEqual(warningSeq(retained));
    expect(replayed.map((r) => r.seq)).toEqual(replayed.map((_, i) => i));
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('a typed session notice mid-turn', () => {
  const BEFORE = 'chunk emitted before the notice';
  const AFTER = 'chunk emitted after the notice';

  const typedNotice = {
    sessionUpdate: 'notice',
    severity: 'warning',
    title: 'skill bundle exceeded its budget',
  };

  type NoticeTurns = {
    manager: AcpThreadManager;
    threadId: string;
    updates: () => Promise<Record<string, unknown>[]>;
    live: ThreadServerFrame[];
    promptAgain: () => Promise<void>;
  };

  async function startThreadEmittingNotice(): Promise<NoticeTurns> {
    const contentDir = tmp();
    const localDir = tmp();
    const binDir = tmp();
    writeRegistryAgentShims(binDir, [agentTextUpdate(BEFORE), typedNotice, agentTextUpdate(AFTER)]);
    const manager = registryManagerFor('codex-acp', contentDir, localDir, binDir);
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'registry', id: 'codex-acp' } });
    const ready = (what: string) =>
      waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, what);
    await ready('agent ready');
    const live: ThreadServerFrame[] = [];
    await manager.subscribe(info.threadId, 0, (frame) => {
      live.push(frame);
    });

    const promptAgain = async () => {
      manager.sendPrompt(info.threadId, 'go');
      await ready('turn ended');
    };
    await promptAgain();

    return {
      manager,
      threadId: info.threadId,
      live,
      promptAgain,
      updates: async () => {
        const events: ThreadEvent[] = [];
        const sink = (frame: ThreadServerFrame) => {
          if (frame.op === 'event') events.push(frame.event);
          if (frame.op === 'events') events.push(...frame.events);
        };
        await manager.subscribe(info.threadId, 0, sink);
        manager.unsubscribe(info.threadId, sink);
        return events
          .filter((e) => e.kind === 'session_update')
          .map((e) => (e as { update: Record<string, unknown> }).update);
      },
    };
  }

  const textOf = (updates: Record<string, unknown>[]): string =>
    updates.map((u) => (u.content as { text?: string })?.text ?? '').join('');

  test('delivers a typed notice live without adding it to the saved conversation', async () => {
    const thread = await startThreadEmittingNotice();
    const updates = await thread.updates();
    expect(thread.live.filter((f) => f.op === 'notice')).toEqual([
      {
        op: 'notice',
        threadId: thread.threadId,
        severity: typedNotice.severity,
        text: typedNotice.title,
      },
    ]);
    expect(updates.map((u) => u.sessionUpdate)).toEqual([
      'agent_message_chunk',
      'agent_message_chunk',
    ]);
    expect(textOf(updates)).toContain(BEFORE);
    expect(textOf(updates)).toContain(AFTER);
  }, 45_000);

  test('leaves the connection usable for a whole further turn', async () => {
    const thread = await startThreadEmittingNotice();
    const firstTurn = textOf(await thread.updates());

    await thread.promptAgain();
    const bothTurns = textOf(await thread.updates());

    expect(bothTurns.split(AFTER)).toHaveLength(3);
    expect(bothTurns.length).toBe(firstTurn.length * 2);
    expect(thread.manager.getInfo(thread.threadId)?.status).toBe('ready');
  }, 60_000);
});

describe('AcpThreadManager brain skill delivery', () => {
  const BLOCKS_AGENT = `
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const notify = (update) =>
  write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update } });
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
    const reply = (result) =>
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') {
      reply({
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { embeddedContext: process.env.FAKE_EMBEDDED === '1' },
        },
      });
    } else if (msg.method === 'session/new') {
      reply({ sessionId: 's1' });
    } else if (msg.method === 'session/prompt') {
      notify({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'blocks:' + JSON.stringify(msg.params.prompt) },
      });
      reply({ stopReason: 'end_turn' });
    } else if (msg.id !== undefined) {
      reply({});
    }
  }
});
`;

  type EchoedBlock = { type: string; text?: string; resource?: Record<string, string> };

  function writeBlocksAgent(localDir: string, id: string, embeddedContext: boolean): void {
    const agentPath = join(localDir, `${id}-blocks-agent.mjs`);
    writeFileSync(agentPath, BLOCKS_AGENT);
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        {
          id,
          name: `Fake ${id}`,
          command: 'node',
          args: [agentPath],
          env: { FAKE_EMBEDDED: embeddedContext ? '1' : '0' },
        },
      ]),
    );
  }

  async function firstPromptBlocks(
    manager: AcpThreadManager,
    agentId: string,
    prompt: string,
    source: 'custom' | 'registry' = 'custom',
  ): Promise<EchoedBlock[]> {
    const info = await manager.createThread({ agent: { source, id: agentId } });
    const events: ThreadEvent[] = [];
    await manager.subscribe(info.threadId, 0, (frame: ThreadServerFrame) => {
      if (frame.op === 'event') events.push(frame.event);
      if (frame.op === 'events') events.push(...frame.events);
    });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, prompt);
    const echoed = (): string | undefined =>
      events
        .filter((e) => e.kind === 'session_update')
        .map((e) => (e.update as { content?: { text?: string } }).content?.text ?? '')
        .find((text) => text.startsWith('blocks:'));
    await waitUntil(() => echoed() !== undefined, 15_000, 'echoed prompt blocks');
    return JSON.parse((echoed() as string).slice('blocks:'.length)) as EchoedBlock[];
  }

  function geminiRegistryManager(
    localDir: string,
    embeddedContext: boolean,
    extra?: Parameters<typeof makeManager>[2],
  ): AcpThreadManager {
    const binDir = tmp();
    writeRegistryAgentShims(binDir, []);
    writeFileSync(
      join(binDir, 'agent.mjs'),
      `process.env.FAKE_EMBEDDED = ${JSON.stringify(embeddedContext ? '1' : '0')};\n${BLOCKS_AGENT}`,
    );
    return registryManagerFor('gemini', tmp(), localDir, binDir, extra);
  }

  const bundledSkillText = (): string =>
    openKnowledgeSkillTextFor(
      readFileSync(join(resolveBundledSkillDir('discovery'), BRAIN_SKILL_ENTRY), 'utf8'),
      currentDesktopProduct(),
    );

  test('stages the shipped bundle under localDir and points the first prompt at it', async () => {
    const localDir = tmp();
    writeBlocksAgent(localDir, 'pointer-agent', false);
    const manager = makeManager(tmp(), localDir);

    const blocks = await firstPromptBlocks(manager, 'pointer-agent', 'hello');
    expect(blocks).toEqual([{ type: 'text', text: `${stagedSkillNote(localDir)}\n\nhello` }]);
    expect(readFileSync(stagedSkillPath(localDir), 'utf8')).toBe(bundledSkillText());
  }, 30_000);

  test('a content subfolder still receives the pointer above its cwd', async () => {
    const brainDir = tmp();
    const contentDir = join(brainDir, 'docs');
    const localDir = join(brainDir, '.openknowledge', 'local');
    mkdirSync(contentDir, { recursive: true });
    mkdirSync(localDir, { recursive: true });
    writeBlocksAgent(localDir, 'subfolder-agent', false);
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const manager = makeManager(contentDir, localDir, { log: capturingLog(lines) });

    const blocks = await firstPromptBlocks(manager, 'subfolder-agent', 'hello');
    expect(isWithin(contentDir, stagedSkillPath(localDir))).toBe(false);
    expect(blocks).toEqual([{ type: 'text', text: `${stagedSkillNote(localDir)}\n\nhello` }]);
    expect(lines.some((line) => line.msg.includes('skill staged above agent cwd'))).toBe(true);
  }, 30_000);

  test('concurrent connects share staging and a later connect still repairs changes', async () => {
    const localDir = tmp();
    writeBlocksAgent(localDir, 'concurrent-agent', false);
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const manager = makeManager(tmp(), localDir, { log: capturingLog(lines) });
    await manager.init();
    let coordinate = true;
    const requested = vi.spyOn(LaunchPreparation.prototype, 'stageProjectSkill');
    const stageBrainSkill = projectSkillStaging.stageBrainSkill;
    const stage = vi
      .spyOn(projectSkillStaging, 'stageBrainSkill')
      .mockImplementation(async (options) => {
        if (coordinate)
          await waitUntil(
            () => requested.mock.calls.length >= 2,
            10_000,
            'the second connect to ask for the staged skill',
          );
        return stageBrainSkill(options);
      });
    await Promise.all([
      firstPromptBlocks(manager, 'concurrent-agent', 'first'),
      firstPromptBlocks(manager, 'concurrent-agent', 'second'),
    ]);
    expect(stage).toHaveBeenCalledTimes(1);
    const staged = lines.find((line) => line.msg.includes('project skill staged'));
    expect(staged?.obj).toMatchObject({ localDir });
    expect(staged?.obj).not.toHaveProperty('threadId');
    expect(staged?.obj).not.toHaveProperty('agentId');

    coordinate = false;
    writeFileSync(stagedSkillPath(localDir), 'modified');
    await firstPromptBlocks(manager, 'concurrent-agent', 'third');
    expect(stage).toHaveBeenCalledTimes(2);
    expect(readFileSync(stagedSkillPath(localDir), 'utf8')).toBe(bundledSkillText());
  }, 30_000);

  test.skipIf(process.platform === 'win32')(
    'registry gemini receives no pointer when the inline skill cannot be read',
    async () => {
      const localDir = tmp();
      const sourceDir = tmp();
      mkdirSync(join(sourceDir, BRAIN_SKILL_ENTRY));
      const lines: { obj: Record<string, unknown>; msg: string }[] = [];
      const manager = geminiRegistryManager(localDir, true, {
        projectSkillSourceDir: sourceDir,
        log: capturingLog(lines),
      });

      const blocks = await firstPromptBlocks(manager, 'gemini', 'hello', 'registry');
      expect(blocks).toEqual([{ type: 'text', text: `${ACP_ENVIRONMENT_NOTE}\n\nhello` }]);
      const failure = lines.find((line) => line.msg.includes('skill inline read failed'));
      expect(failure?.obj.err).toMatchObject({ code: 'EISDIR' });
    },
    30_000,
  );

  test('sends the plain note when staging fails, and never blocks the spawn', async () => {
    const localDir = tmp();
    writeBlocksAgent(localDir, 'degrade-agent', false);
    const manager = makeManager(tmp(), localDir, {
      projectSkillSourceDir: join(localDir, 'no-such-bundle'),
    });

    const blocks = await firstPromptBlocks(manager, 'degrade-agent', 'hello');
    expect(blocks).toEqual([{ type: 'text', text: `${ACP_ENVIRONMENT_NOTE}\n\nhello` }]);
    expect(existsSync(brainSkillStageDir(localDir))).toBe(false);
  }, 30_000);

  test('sends the plain note when the bundled skill is missing, and never blocks the spawn', async () => {
    const localDir = tmp();
    writeBlocksAgent(localDir, 'unbundled-agent', false);
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    vi.spyOn(bundledSkills, 'resolveBundledSkillDir').mockImplementation(() => {
      throw new Error('no bundled skill in this build');
    });
    const manager = makeManager(tmp(), localDir, { log: capturingLog(lines) });

    const blocks = await firstPromptBlocks(manager, 'unbundled-agent', 'hello');
    expect(blocks).toEqual([{ type: 'text', text: `${ACP_ENVIRONMENT_NOTE}\n\nhello` }]);
    const failures = lines.filter((line) => line.msg === '[acp-threads] skill staging failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.obj.err).toMatchObject({ message: 'no bundled skill in this build' });
    expect(existsSync(brainSkillStageDir(localDir))).toBe(false);
  }, 30_000);

  test('sends the plain note when staging is switched off', async () => {
    const localDir = tmp();
    writeBlocksAgent(localDir, 'off-agent', false);
    const manager = makeManager(tmp(), localDir, { projectSkillSourceDir: null });

    const blocks = await firstPromptBlocks(manager, 'off-agent', 'hello');
    expect(blocks).toEqual([{ type: 'text', text: `${ACP_ENVIRONMENT_NOTE}\n\nhello` }]);
    expect(existsSync(brainSkillStageDir(localDir))).toBe(false);
  }, 30_000);

  test.skipIf(process.platform === 'win32')(
    'registry gemini gets the skill body inline as an embedded resource',
    async () => {
      const localDir = tmp();
      const manager = geminiRegistryManager(localDir, true);

      const blocks = await firstPromptBlocks(manager, 'gemini', 'hello', 'registry');
      const skillPath = stagedSkillPath(localDir);
      expect(blocks).toEqual([
        { type: 'text', text: `${buildEnvironmentNote({ skillPath, inline: true })}\n\nhello` },
        {
          type: 'resource',
          resource: {
            uri: pathToFileURL(skillPath).href,
            mimeType: 'text/markdown',
            text: bundledSkillText(),
          },
        },
      ]);
    },
    30_000,
  );

  test.skipIf(process.platform === 'win32')(
    'registry gemini without embeddedContext still gets the body, as a text block',
    async () => {
      const localDir = tmp();
      const manager = geminiRegistryManager(localDir, false);

      const blocks = await firstPromptBlocks(manager, 'gemini', 'hello', 'registry');
      expect(blocks).toHaveLength(2);
      expect(blocks[0]?.type).toBe('text');
      expect(blocks[1]?.type).toBe('text');
      expect(blocks[1]?.text).toContain(bundledSkillText());
    },
    30_000,
  );
});

describe('registry adapter acquisition probe scope across thread opens', () => {
  const PINNED_ADAPTER = 'probe-scope-manager-fixture';
  const PINNED_DESCRIPTOR = `${PINNED_ADAPTER}@7.0.0`;

  const acquisitionBin = (home: string, agentSource: string): { bin: string; probeLog: string } => {
    const bin = join(home, 'bin');
    mkdirSync(bin);
    installNodeFixture(bin);
    const probeLog = join(home, 'probes.log');
    writeExecutable(
      join(bin, 'npx'),
      `if (process.argv.slice(2).join(' ') === '--version') process.exit(0);\n${agentSource}`,
    );
    writeRecordingNpm(bin, probeLog);
    return { bin, probeLog };
  };

  const recordingAcquisitionBin = (home: string): { bin: string; probeLog: string } =>
    acquisitionBin(
      home,
      `let buffer = '';
       process.stdin.setEncoding('utf8');
       process.stdin.on('data', (chunk) => {
         buffer += chunk;
         let idx = buffer.indexOf('\\n');
         while (idx !== -1) {
           const line = buffer.slice(0, idx);
           buffer = buffer.slice(idx + 1);
           idx = buffer.indexOf('\\n');
           if (line.trim() === '') continue;
           const reply = { jsonrpc: '2.0', id: JSON.parse(line).id, error: { code: -32603, message: 'fixture adapter declines to initialize' } };
           process.stdout.write(JSON.stringify(reply) + '\\n');
         }
       });`,
    );

  const resumableAcquisitionBin = (home: string): { bin: string; probeLog: string } =>
    acquisitionBin(home, RESUMABLE_AGENT_SOURCE);

  const pinnedAdapterManager = (
    home: string,
    bin: string,
    env?: Record<string, string>,
  ): { agentId: string; manager: AcpThreadManager } => {
    const localDir = tmp();
    const agent = registryPackage(PINNED_DESCRIPTOR, 'npx', { PATH: bin, ...env });
    const registry = new AcpRegistry({
      localDir,
      log,
      fetchImpl: async () => new Response(JSON.stringify({ agents: [agent] })),
    });
    return { agentId: agent.id, manager: makeManager(home, localDir, { registry }) };
  };

  test('two thread opens of one pinned registry adapter acquire it once', async () => {
    await withAcquisitionHome(async (home) => {
      const { bin, probeLog } = recordingAcquisitionBin(home);
      const { agentId, manager } = pinnedAdapterManager(home, bin);

      const first = await manager.createThread({ agent: { source: 'registry', id: agentId } });
      await waitUntil(
        () => manager.getInfo(first.threadId)?.status === 'error',
        20_000,
        'the first open to settle',
      );
      const second = await manager.createThread({ agent: { source: 'registry', id: agentId } });
      await waitUntil(
        () => manager.getInfo(second.threadId)?.status === 'error',
        20_000,
        'the second open to settle',
      );

      expect(probedDescriptors(probeLog)).toEqual([PINNED_DESCRIPTOR]);
    });
  }, 60_000);

  test('a retry re-acquires the pinned adapter instead of reusing the open probe', async () => {
    await withAcquisitionHome(async (home) => {
      const { bin, probeLog } = recordingAcquisitionBin(home);
      const { agentId, manager } = pinnedAdapterManager(home, bin);

      const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'error',
        20_000,
        'the open to settle',
      );
      expect(probedDescriptors(probeLog)).toEqual([PINNED_DESCRIPTOR]);

      await manager.retryThread(info.threadId).catch(() => {});

      expect(probedDescriptors(probeLog)).toEqual([PINNED_DESCRIPTOR, PINNED_DESCRIPTOR]);
    });
  }, 60_000);

  test('a resume reuses the acquisition its open made instead of probing again', async () => {
    await withAcquisitionHome(async (home) => {
      const { bin, probeLog } = resumableAcquisitionBin(home);
      const { agentId, manager } = pinnedAdapterManager(home, bin, {
        FAKE_CAPS: 'resume,load',
      });
      await manager.init();

      const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'ready',
        20_000,
        'the open to become ready',
      );
      manager.sendPrompt(info.threadId, 'retain this session');
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'ready',
        20_000,
        'the turn to end',
      );
      await manager.closeThread(info.threadId);
      const beforeResume = (await statusesOf(manager, info.threadId)).length;

      await manager.resumeThread(info.threadId);
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'ready',
        20_000,
        'the resumed thread to become ready',
      );

      expect(probedDescriptors(probeLog)).toEqual([PINNED_DESCRIPTOR]);
      const afterResume = (await statusesOf(manager, info.threadId)).slice(beforeResume);
      expect(afterResume[0]).toBe('spawning');
      expect(afterResume).not.toContain('installing');
    });
  }, 90_000);

  test('a resume whose runtime offer goes unanswered expires on the budget the resume waits on', async () => {
    await withAcquisitionHome(async (home) => {
      const { bin } = resumableAcquisitionBin(home);
      const localDir = tmp();
      const runtimeRoot = tmp();
      const agent = registryPackage(PINNED_DESCRIPTOR, 'npx', {
        PATH: bin,
        FAKE_CAPS: 'resume,load',
      });
      const registry = new AcpRegistry({
        localDir,
        log,
        fetchImpl: async () => new Response(JSON.stringify({ agents: [agent] })),
      });
      const manager = makeManager(home, localDir, {
        registry,
        runtimeInstall: { root: runtimeRoot },
      });
      await manager.init();

      const events: ThreadEvent[] = [];
      const info = await manager.createThread({ agent: { source: 'registry', id: agent.id } });
      await manager.subscribe(info.threadId, 0, (frame) => {
        if (frame.op === 'event') events.push(frame.event);
        else if (frame.op === 'events') events.push(...frame.events);
      });
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'ready',
        20_000,
        'the open to become ready',
      );
      manager.sendPrompt(info.threadId, 'retain this session');
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'ready',
        20_000,
        'the turn to end',
      );
      expect(internals(manager).sessionId(info.threadId)).toBe('sess-fixed');
      await manager.closeThread(info.threadId);
      expect(manager.getInfo(info.threadId)?.archived).toBe(true);

      for (const leaf of ['npx', 'npx.cjs', 'npx.cmd']) {
        rmSync(join(bin, leaf), { force: true });
      }

      let refusal: unknown;
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const resuming = manager.resumeThread(info.threadId).catch((error: unknown) => error);
        await waitUntil(
          () => events.some((event) => event.kind === 'runtime_consent_request'),
          20_000,
          'the resume to offer the managed runtime',
        );
        await vi.advanceTimersByTimeAsync(BLOCKING_CONSENT_BUDGET_MS + 1_000);
        await waitUntil(
          () => events.some((event) => event.kind === 'runtime_consent_resolved'),
          20_000,
          'the offer to expire on the budget the resume is waiting on',
        );
        refusal = await resuming;
      } finally {
        vi.useRealTimers();
      }

      const resolved = events.find(
        (event): event is Extract<ThreadEvent, { kind: 'runtime_consent_resolved' }> =>
          event.kind === 'runtime_consent_resolved',
      );
      expect(resolved?.decision).toBe('timeout');
      expect(refusal).toMatchObject({
        message: expect.stringContaining('expired before it was answered'),
      });

      await waitUntil(
        () => events.some((event) => event.kind === 'status' && event.status === 'exited'),
        20_000,
        'the resume to record its terminal status',
      );
      const terminal = events
        .filter(
          (event): event is Extract<ThreadEvent, { kind: 'status' }> => event.kind === 'status',
        )
        .at(-1);
      expect(terminal?.status).toBe('exited');
      expect(terminal?.failure?.agentMessage).toContain('expired before it was answered');
      expect(
        terminal?.failure?.agentMessage,
        're-offering the download would tell the user an offer they let expire was never made',
      ).not.toContain('OpenKnowledge can download a private copy');
    });
  }, 120_000);

  test('an open that really probes the registry reports installing while it probes', async () => {
    await withAcquisitionHome(async (home) => {
      const { bin, probeLog } = recordingAcquisitionBin(home);
      const { agentId, manager } = pinnedAdapterManager(home, bin);

      const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'error',
        20_000,
        'the open to settle',
      );

      expect(probedDescriptors(probeLog)).toEqual([PINNED_DESCRIPTOR]);
      expect(await statusesOf(manager, info.threadId)).toEqual([
        'spawning',
        'installing',
        'spawning',
        'error',
      ]);
    });
  }, 60_000);

  test('a second open served from the warm memo never reports installing', async () => {
    await withAcquisitionHome(async (home) => {
      const { bin, probeLog } = recordingAcquisitionBin(home);
      const { agentId, manager } = pinnedAdapterManager(home, bin);

      const first = await manager.createThread({ agent: { source: 'registry', id: agentId } });
      await waitUntil(
        () => manager.getInfo(first.threadId)?.status === 'error',
        20_000,
        'the first open to settle',
      );
      const second = await manager.createThread({ agent: { source: 'registry', id: agentId } });
      await waitUntil(
        () => manager.getInfo(second.threadId)?.status === 'error',
        20_000,
        'the second open to settle',
      );

      expect(probedDescriptors(probeLog)).toEqual([PINNED_DESCRIPTOR]);
      const statuses = await statusesOf(manager, second.threadId);
      expect(statuses[0]).toBe('spawning');
      expect(statuses).not.toContain('installing');
    });
  }, 60_000);

  test('an unpinned registry package resolves without reporting installing', async () => {
    await withAcquisitionHome(async (home) => {
      const { bin, probeLog } = recordingAcquisitionBin(home);
      const localDir = tmp();
      const agent = registryPackage(PINNED_ADAPTER, 'npx', { PATH: bin });
      const registry = new AcpRegistry({
        localDir,
        log,
        fetchImpl: async () => new Response(JSON.stringify({ agents: [agent] })),
      });
      const manager = makeManager(home, localDir, { registry });

      const info = await manager.createThread({ agent: { source: 'registry', id: agent.id } });
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'error',
        20_000,
        'the open to settle',
      );

      expect(probedDescriptors(probeLog)).toEqual([]);
      const statuses = await statusesOf(manager, info.threadId);
      expect(statuses[0]).toBe('spawning');
      expect(statuses).not.toContain('installing');
    });
  }, 60_000);

  test('a retry re-acquires its own adapter and leaves a second adapter memoized', async () => {
    const BYSTANDER_DESCRIPTOR = 'probe-scope-bystander-fixture@3.0.0';
    await withAcquisitionHome(async (home) => {
      const { bin, probeLog } = recordingAcquisitionBin(home);
      const localDir = tmp();
      const retried = {
        ...registryPackage(PINNED_DESCRIPTOR, 'npx', { PATH: bin }),
        id: 'adapter-retried',
      };
      const bystander = {
        ...registryPackage(BYSTANDER_DESCRIPTOR, 'npx', { PATH: bin }),
        id: 'adapter-bystander',
      };
      const registry = new AcpRegistry({
        localDir,
        log,
        fetchImpl: async () => new Response(JSON.stringify({ agents: [retried, bystander] })),
      });
      const manager = makeManager(home, localDir, { registry });
      const settle = async (agentId: string): Promise<string> => {
        const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
        await waitUntil(
          () => manager.getInfo(info.threadId)?.status === 'error',
          20_000,
          `the ${agentId} open to settle`,
        );
        return info.threadId;
      };

      const retriedThread = await settle(retried.id);
      await settle(bystander.id);
      expect(probedDescriptors(probeLog)).toEqual([PINNED_DESCRIPTOR, BYSTANDER_DESCRIPTOR]);

      await manager.retryThread(retriedThread).catch(() => {});
      expect(probedDescriptors(probeLog)).toEqual([
        PINNED_DESCRIPTOR,
        BYSTANDER_DESCRIPTOR,
        PINNED_DESCRIPTOR,
      ]);

      await settle(bystander.id);

      expect(probedDescriptors(probeLog)).toEqual([
        PINNED_DESCRIPTOR,
        BYSTANDER_DESCRIPTOR,
        PINNED_DESCRIPTOR,
      ]);
    });
  }, 90_000);

  test('the refusal recovery reinstalls at most once', async () => {
    await withAcquisitionHome(async (home) => {
      const launchLog = join(home, 'launches.log');
      const refusal = `npm error npx canceled due to missing packages and no YES option: ${JSON.stringify([PINNED_DESCRIPTOR])}\n`;
      const { bin } = acquisitionBin(
        home,
        `const args = process.argv.slice(2);
         if (args.includes('--call=exit 0')) process.exit(0);
         process.getBuiltinModule('node:fs').appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify(args) + '\\n');
         process.stderr.write(${JSON.stringify(refusal)}, () => process.exit(1));`,
      );
      const { agentId, manager } = pinnedAdapterManager(home, bin);

      const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
      await waitUntil(
        () =>
          ['error', 'exited'].includes(manager.getInfo(info.threadId)?.status ?? '') ||
          launchesIn(launchLog).length > 2,
        30_000,
        'the refused launch to settle',
      );

      expect(launchesIn(launchLog)).toHaveLength(2);
      const statuses = await statusesOf(manager, info.threadId);
      expect(statuses.filter((status) => status === 'installing' || status === 'spawning')).toEqual(
        ['spawning', 'installing', 'spawning', 'installing', 'spawning'],
      );
      expect(statuses.at(-1)).toBe('error');
    });
  }, 60_000);

  test('a conversation closed during its install starts no agent', async () => {
    await withAcquisitionHome(async (home) => {
      const hold = join(home, 'install.hold');
      const launchLog = join(home, 'launches.log');
      const { bin } = acquisitionBin(
        home,
        `const fs = process.getBuiltinModule('node:fs');
         const args = process.argv.slice(2);
         if (args.includes('--call=exit 0')) {
           const parent = process.ppid;
           const poll = setInterval(() => {
             if (!fs.existsSync(${JSON.stringify(hold)}) || process.ppid !== parent) {
               clearInterval(poll);
               process.exit(0);
             }
           }, 25);
         } else {
           fs.appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify(args) + '\\n');
           ${RESUMABLE_AGENT_SOURCE}
         }`,
      );
      const { agentId, manager } = pinnedAdapterManager(home, bin, {
        FAKE_CAPS: 'resume,load',
      });
      await manager.init();

      const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'ready',
        20_000,
        'the open to become ready',
      );
      manager.sendPrompt(info.threadId, 'retain this session');
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'ready',
        20_000,
        'the turn to end',
      );
      await manager.closeThread(info.threadId);
      expect(manager.getInfo(info.threadId)?.archived).toBe(true);
      const firstOpen = launchesIn(launchLog);
      expect(firstOpen).toHaveLength(1);

      resetAcquisitionCache();
      rmSync(join(openKnowledgeUserHomeDir(), 'acp-agents', 'npx-installed.json'));
      writeFileSync(hold, '');
      const resuming = manager.resumeThread(info.threadId).catch((error: unknown) => error);
      try {
        await waitUntil(
          () => manager.getInfo(info.threadId)?.status === 'installing',
          20_000,
          'the resume to install the adapter',
        );
        await manager.closeThread(info.threadId);
      } finally {
        rmSync(hold, { force: true });
      }
      await resuming;

      try {
        expect(launchesIn(launchLog)).toEqual(firstOpen);
        expect(manager.getInfo(info.threadId)?.status).not.toBe('ready');
      } finally {
        const child = internals(manager).child(info.threadId);
        if (child) await terminateAgentTree(child, { graceMs: 2_000 });
      }
    });
  }, 90_000);
});

describe.skipIf(process.platform === 'win32')(
  'status frames while an agent package is really being installed',
  () => {
    const heldInstallManager = (
      held: HeldInstallRegistry,
      distribution: RegistryAgent['distribution'],
      extra?: Parameters<typeof makeManager>[2],
    ): { agentId: string; manager: AcpThreadManager } => {
      const localDir = tmp();
      const agent: RegistryAgent = {
        id: 'held-install',
        name: 'Held install agent',
        version: '1.0.0',
        distribution,
      };
      const registry = new AcpRegistry({
        localDir,
        log,
        fetchImpl: async () => new Response(JSON.stringify({ agents: [agent] })),
      });
      return {
        agentId: agent.id,
        manager: makeManager(held.home, localDir, {
          registry,
          projectSkillSourceDir: null,
          ...extra,
        }),
      };
    };

    const binaryDistribution = (held: HeldInstallRegistry): RegistryAgent['distribution'] => {
      const platformKey = registryPlatformKey();
      if (platformKey === null) throw new Error('this platform has no registry binary key');
      return { binary: { [platformKey]: held.binaryTarget } };
    };

    const expectNpxLeavingStaleEntries = async (): Promise<void> => {
      const npx = await native('npx', ['--version']);
      expect(npx.code, npx.stderr).toBe(0);
      expect(
        Number.parseInt(npx.stdout, 10),
        `npx ${npx.stdout.trim()} cannot leave the stale entry this test reinstalls; it needs npm 11 or later`,
      ).toBeGreaterThanOrEqual(11);
    };

    const statusOnceReached = async (
      read: () => string | undefined,
      wanted: string,
      ms: number,
    ): Promise<string | undefined> => {
      const deadline = Date.now() + ms;
      let seen = read();
      while (seen !== wanted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        seen = read();
      }
      return seen;
    };

    const leaveStaleNpxEntry = (held: HeldInstallRegistry): void => {
      const npxCache = join(held.home, 'npm-cache', '_npx');
      const entries = readdirSync(npxCache);
      expect(entries).toHaveLength(1);
      const packageJson = join(npxCache, String(entries[0]), 'package.json');
      expect(existsSync(packageJson)).toBe(true);
      rmSync(packageJson);
      rmSync(join(held.home, 'npm-cache', '_cacache'), { recursive: true, force: true });
    };

    test('a cold npx launch reports installing while npx installs the package', async () => {
      await withHeldInstallRegistry(async (held) => {
        const { agentId, manager } = heldInstallManager(held, {
          npx: { package: held.npmPackage },
        });
        try {
          const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          await waitUntil(
            () => held.requested('npm-dependency') > 0,
            30_000,
            'npx to start installing the package',
          );

          await expect
            .poll(() => manager.getInfo(info.threadId)?.status, { timeout: 10_000 })
            .toBe('installing');

          held.release('npm-dependency');
          await expect
            .poll(() => manager.getInfo(info.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');
        } finally {
          await manager.destroy();
        }
      });
    }, 90_000);

    test('a second thread waiting on an in-flight npx install reports installing', async () => {
      await withHeldInstallRegistry(async (held) => {
        const { agentId, manager } = heldInstallManager(held, {
          npx: { package: held.npmPackage },
        });
        try {
          const first = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          await waitUntil(
            () => held.requested('npm-dependency') > 0,
            30_000,
            "the first thread's npx to start installing the package",
          );
          const second = await manager.createThread({
            agent: { source: 'registry', id: agentId },
          });

          await expect
            .poll(() => manager.getInfo(second.threadId)?.status, { timeout: 10_000 })
            .toBe('installing');

          held.release('npm-dependency');
          await expect
            .poll(() => manager.getInfo(first.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');
          await expect
            .poll(() => manager.getInfo(second.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');
        } finally {
          await manager.destroy();
        }
      });
    }, 90_000);

    test.each(['granted', 'declined', 'closed', 'timeout'] as const)(
      'unverified binaries wait for approval: %s',
      async (decision) => {
        await withHeldInstallRegistry(async (held) => {
          const distribution = binaryDistribution(held);
          for (const target of Object.values(distribution.binary ?? {})) delete target.sha256;
          const { agentId, manager } = heldInstallManager(held, distribution);
          const events: ThreadEvent[] = [];
          try {
            if (decision === 'timeout') vi.useFakeTimers({ shouldAdvanceTime: true });
            const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
            await manager.subscribe(info.threadId, 0, (frame) => {
              if (frame.op === 'event') events.push(frame.event);
              if (frame.op === 'events') events.push(...frame.events);
            });
            await waitUntil(
              () => events.some((event) => event.kind === 'binary_consent_request'),
              10_000,
              'binary approval request',
            );
            const request = events.find((event) => event.kind === 'binary_consent_request');
            if (request?.kind !== 'binary_consent_request')
              throw new Error('missing binary approval');
            expect(request.archive).toBe(held.binaryTarget.archive);
            expect(manager.getInfo(info.threadId)?.status).toBe('awaiting_permission');
            expect(held.requested('binary-archive')).toBe(0);
            if (decision === 'closed') {
              await manager.closeThread(info.threadId);
              expect(() =>
                manager.respondBinaryConsent(info.threadId, request.requestId, { kind: 'granted' }),
              ).toThrow(/no thread/);
            } else if (decision === 'timeout') {
              await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1);
              await waitUntil(
                () =>
                  events.some(
                    (event) =>
                      event.kind === 'binary_consent_resolved' && event.decision === 'timeout',
                  ),
                10_000,
                'approval timeout to be delivered',
              );
              vi.useRealTimers();
            } else {
              manager.respondBinaryConsent(info.threadId, request.requestId, { kind: decision });
            }
            if (decision === 'granted') {
              await waitUntil(
                () => held.requested('binary-archive') > 0,
                10_000,
                'approved download',
              );
              held.release('binary-archive');
              await expect
                .poll(() => manager.getInfo(info.threadId)?.status, { timeout: 30_000 })
                .toBe('ready');
            } else {
              if (decision === 'closed') expect(manager.getInfo(info.threadId)).toBeUndefined();
              else {
                await expect
                  .poll(() => manager.getInfo(info.threadId)?.status, { timeout: 10_000 })
                  .toBe('error');
                await expect
                  .poll(
                    () =>
                      events.findLast(
                        (event) => event.kind === 'status' && event.status === 'error',
                      ),
                    { timeout: 10_000 },
                  )
                  .toMatchObject({ failure: { reason: 'connect', installReason: 'not-approved' } });
              }
              expect(held.requested('binary-archive')).toBe(0);
            }
          } finally {
            vi.useRealTimers();
            await manager.destroy();
          }
        });
      },
      60_000,
    );

    test('a cold binary agent launch reports installing while its archive downloads', async () => {
      await withHeldInstallRegistry(async (held) => {
        const { agentId, manager } = heldInstallManager(held, binaryDistribution(held));
        try {
          const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          await waitUntil(
            () => held.requested('binary-archive') > 0,
            30_000,
            'the agent archive download to start',
          );

          await expect
            .poll(() => manager.getInfo(info.threadId)?.status, { timeout: 10_000 })
            .toBe('installing');

          held.release('binary-archive');
          await expect
            .poll(() => manager.getInfo(info.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');
        } finally {
          await manager.destroy();
        }
      });
    }, 90_000);

    test('a binary archive whose checksum does not match fails naming the mismatch', async () => {
      await withHeldInstallRegistry(async (held) => {
        held.release('binary-archive');
        const platformKey = registryPlatformKey();
        if (platformKey === null) throw new Error('this platform has no registry binary key');
        const { agentId, manager } = heldInstallManager(held, {
          binary: { [platformKey]: { ...held.binaryTarget, sha256: '0'.repeat(64) } },
        });
        try {
          const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          await expect
            .poll(() => manager.getInfo(info.threadId)?.status, { timeout: 30_000 })
            .toBe('error');
          const events: ThreadEvent[] = [];
          await manager.subscribe(info.threadId, 0, (frame) => {
            if (frame.op === 'event') events.push(frame.event);
            else if (frame.op === 'events') events.push(...frame.events);
          });
          expect(
            events.filter((event) => event.kind === 'status' && event.status === 'error').at(-1),
          ).toMatchObject({
            failure: {
              reason: 'connect',
              installReason: 'checksum-mismatch',
              agentMessage: expect.stringContaining('checksum mismatch'),
            },
          });
        } finally {
          await manager.destroy();
        }
      });
    }, 90_000);

    test('resuming an archived chat downloads a binary archive again after a remembered checksum failure', async () => {
      await withHeldInstallRegistry(async (held) => {
        held.release('binary-archive');
        const { agentId, manager } = heldInstallManager(held, binaryDistribution(held));
        const events = async (threadId: string) => {
          const seen: ThreadEvent[] = [];
          await manager.subscribe(threadId, 0, (frame) => {
            if (frame.op === 'event') seen.push(frame.event);
            else if (frame.op === 'events') seen.push(...frame.events);
          });
          return seen;
        };
        try {
          const chat = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          await expect
            .poll(() => manager.getInfo(chat.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');
          manager.sendPrompt(chat.threadId, 'hello');
          await expect
            .poll(async () => (await events(chat.threadId)).some((e) => e.kind === 'turn_ended'), {
              timeout: 30_000,
            })
            .toBe(true);
          await manager.closeThread(chat.threadId);
          expect(manager.getInfo(chat.threadId)?.archived).toBe(true);
          rmSync(join(openKnowledgeUserHomeDir(), 'acp-agents', 'held-install'), {
            recursive: true,
            force: true,
          });

          held.answerCorrupted('binary-archive', true);
          const other = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          await expect
            .poll(() => manager.getInfo(other.threadId)?.status, { timeout: 30_000 })
            .toBe('error');
          expect(
            (await events(other.threadId))
              .filter((e) => e.kind === 'status' && e.status === 'error')
              .at(-1),
          ).toMatchObject({ failure: { installReason: 'checksum-mismatch' } });
          expect(held.requested('binary-archive')).toBe(2);
          held.answerCorrupted('binary-archive', false);

          await manager.resumeThread(chat.threadId);
          expect(held.requested('binary-archive')).toBe(3);
          expect(manager.getInfo(chat.threadId)).toMatchObject({
            status: 'ready',
            archived: false,
          });
        } finally {
          await manager.destroy();
        }
      });
    }, 90_000);

    test('Retry downloads a binary archive again after a remembered checksum failure that new threads keep', async () => {
      await withHeldInstallRegistry(async (held) => {
        held.release('binary-archive');
        held.answerCorrupted('binary-archive', true);
        const { agentId, manager } = heldInstallManager(held, binaryDistribution(held));
        const lastError = async (threadId: string) => {
          const events: ThreadEvent[] = [];
          await manager.subscribe(threadId, 0, (frame) => {
            if (frame.op === 'event') events.push(frame.event);
            else if (frame.op === 'events') events.push(...frame.events);
          });
          return events
            .filter((event) => event.kind === 'status' && event.status === 'error')
            .at(-1);
        };
        try {
          const first = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          await expect
            .poll(() => manager.getInfo(first.threadId)?.status, { timeout: 30_000 })
            .toBe('error');
          expect(await lastError(first.threadId)).toMatchObject({
            failure: { installReason: 'checksum-mismatch' },
          });
          held.answerCorrupted('binary-archive', false);

          const second = await manager.createThread({
            agent: { source: 'registry', id: agentId },
          });
          await expect
            .poll(() => manager.getInfo(second.threadId)?.status, { timeout: 30_000 })
            .toBe('error');
          expect(await lastError(second.threadId)).toMatchObject({
            failure: { installReason: 'recent-failure' },
          });
          expect(held.requested('binary-archive')).toBe(1);

          await manager.retryThread(second.threadId);
          expect(manager.getInfo(second.threadId)?.status).toBe('ready');
          expect(held.requested('binary-archive')).toBe(2);
        } finally {
          await manager.destroy();
        }
      });
    }, 90_000);

    test('an npx reopen after a completed install never reports installing', async () => {
      await withHeldInstallRegistry(async (held) => {
        const { agentId, manager } = heldInstallManager(held, {
          npx: { package: held.npmPackage },
        });
        try {
          const first = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          held.release('npm-dependency');
          await expect
            .poll(() => manager.getInfo(first.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');
          expect(held.requested('npm-dependency')).toBe(1);

          const second = await manager.createThread({
            agent: { source: 'registry', id: agentId },
          });
          await expect
            .poll(() => manager.getInfo(second.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');

          expect(held.requested('npm-dependency')).toBe(1);
          expect(await statusesOf(manager, second.threadId)).not.toContain('installing');
        } finally {
          await manager.destroy();
        }
      });
    }, 90_000);

    test('a reopen of an installed binary agent never reports installing', async () => {
      await withHeldInstallRegistry(async (held) => {
        const { agentId, manager } = heldInstallManager(held, binaryDistribution(held));
        try {
          const first = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          held.release('binary-archive');
          await expect
            .poll(() => manager.getInfo(first.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');
          expect(held.requested('binary-archive')).toBe(1);

          const second = await manager.createThread({
            agent: { source: 'registry', id: agentId },
          });
          await expect
            .poll(() => manager.getInfo(second.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');

          expect(held.requested('binary-archive')).toBe(1);
          expect(await statusesOf(manager, second.threadId)).not.toContain('installing');
        } finally {
          await manager.destroy();
        }
      });
    }, 90_000);

    test('a uvx reopen after a completed install never reports installing', async (ctx) => {
      ctx.skip(
        !hasUvx || !findExecutable('python3', agentSpawnPath(), executableFacts),
        'uvx and python3 must be available to install a real Python agent',
      );
      await withHeldInstallRegistry(async (held) => {
        const { agentId, manager } = heldInstallManager(held, {
          uvx: { package: held.uvxPackage },
        });
        try {
          const first = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          held.release('wheel');
          await expect
            .poll(() => manager.getInfo(first.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');

          const second = await manager.createThread({
            agent: { source: 'registry', id: agentId },
          });
          await expect
            .poll(() => manager.getInfo(second.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');

          expect(await statusesOf(manager, second.threadId)).not.toContain('installing');
        } finally {
          await manager.destroy();
        }
      });
    }, 90_000);

    test.for(['warm', 'cold'] as const)(
      'a stale npx entry is reinstalled under installing with a %s acquisition memo and no install record',
      { timeout: 90_000 },
      async (memo) => {
        await withHeldInstallRegistry(async (held) => {
          await expectNpxLeavingStaleEntries();
          const { agentId, manager } = heldInstallManager(held, {
            npx: { package: held.npmPackage },
          });
          try {
            const first = await manager.createThread({
              agent: { source: 'registry', id: agentId },
            });
            held.release('npm-dependency');
            await expect
              .poll(() => manager.getInfo(first.threadId)?.status, { timeout: 30_000 })
              .toBe('ready');
            rmSync(join(openKnowledgeUserHomeDir(), 'acp-agents', 'npx-installed.json'));
            if (memo === 'cold') resetAcquisitionCache();
            leaveStaleNpxEntry(held);
            held.rearm('npm-dependency');

            const second = await manager.createThread({
              agent: { source: 'registry', id: agentId },
            });
            await waitUntil(
              () => held.requested('npm-dependency') === 2,
              30_000,
              'npx to reinstall the package into the cleared entry',
            );

            await expect
              .poll(() => manager.getInfo(second.threadId)?.status, { timeout: 10_000 })
              .toBe('installing');

            held.release('npm-dependency');
            await expect
              .poll(() => manager.getInfo(second.threadId)?.status, { timeout: 30_000 })
              .toBe('ready');
          } finally {
            await manager.destroy();
          }
        });
      },
    );

    test('a second thread joining an in-flight version probe reports installing, and its open timeline holds its own wait for the probe', async () => {
      await withHeldInstallRegistry(async (held) => {
        held.rearm('npm-package');
        const probeRanAloneForMs = 200;
        const opens: SettledOpen[] = [];
        const { agentId, manager } = heldInstallManager(
          held,
          { npx: { package: held.npmPackage } },
          { onOpenSettled: (open) => opens.push(open) },
        );
        try {
          const first = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          await waitUntil(
            () => held.requested('npm-package') === 1,
            30_000,
            "the first thread's version probe to fetch the package",
          );
          expect(manager.getInfo(first.threadId)?.status).toBe('installing');
          const probeRequestedAt = performance.now();
          await expect
            .poll(() => performance.now() - probeRequestedAt)
            .toBeGreaterThanOrEqual(probeRanAloneForMs);
          const second = await manager.createThread({
            agent: { source: 'registry', id: agentId },
          });
          const joinedStatus = await statusOnceReached(
            () => manager.getInfo(second.threadId)?.status,
            'installing',
            10_000,
          );

          held.release('npm-package');
          held.release('npm-dependency');
          await expect
            .poll(() => manager.getInfo(first.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');
          await expect
            .poll(() => manager.getInfo(second.threadId)?.status, { timeout: 30_000 })
            .toBe('ready');
          expect(joinedStatus).toBe('installing');
          await expect.poll(() => opens.length, { timeout: 15_000 }).toBe(2);
          const probeWaitOf = (threadId: string): number | undefined =>
            opens.find((open) => open.threadId === threadId)?.steps.packageProbe;
          const firstWaited = probeWaitOf(first.threadId);
          const joinedWaited = probeWaitOf(second.threadId);
          if (firstWaited === undefined || joinedWaited === undefined)
            throw new Error('both opens recorded a packageProbe step');
          expect(joinedWaited).toBeLessThanOrEqual(firstWaited - probeRanAloneForMs / 2);
        } finally {
          await manager.destroy();
        }
      });
    }, 90_000);

    test('a failed npx install goes from installing straight to error', async () => {
      await withHeldInstallRegistry(async (held) => {
        held.answerNotFound('npm-dependency');
        const { agentId, manager } = heldInstallManager(held, {
          npx: { package: held.npmPackage },
        });
        try {
          const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          await waitUntil(
            () => ['error', 'exited'].includes(manager.getInfo(info.threadId)?.status ?? ''),
            30_000,
            'the failed npx install to settle',
          );
          expect(held.requested('npm-dependency')).toBeGreaterThan(0);

          const events: ThreadEvent[] = [];
          await manager.subscribe(info.threadId, 0, (frame) => {
            if (frame.op === 'event') events.push(frame.event);
            else if (frame.op === 'events') events.push(...frame.events);
          });
          const statuses = events.flatMap((event) =>
            event.kind === 'status' ? [event.status] : [],
          );
          expect(statuses).toEqual(['spawning', 'installing', 'error']);
          expect(
            events.filter((event) => event.kind === 'status' && event.status === 'error').at(-1),
          ).toMatchObject({
            failure: {
              reason: 'connect',
              installReason: 'package-unavailable',
              agentMessage: expect.stringContaining(held.npmPackage),
            },
          });
        } finally {
          await manager.destroy();
        }
      });
    }, 90_000);

    test('a dependency the release-date policy refuses during the npx install reports that policy', async () => {
      await withHeldInstallRegistry(
        async (held) => {
          writeFileSync(join(held.home, '.npmrc'), 'before=2025-01-01T00:00:00Z\n');
          const { agentId, manager } = heldInstallManager(held, {
            npx: { package: held.npmPackage },
          });
          try {
            const info = await manager.createThread({
              agent: { source: 'registry', id: agentId },
            });
            await waitUntil(
              () => manager.getInfo(info.threadId)?.status === 'error',
              30_000,
              'the refused npx install to settle',
            );

            const events: ThreadEvent[] = [];
            await manager.subscribe(info.threadId, 0, (frame) => {
              if (frame.op === 'event') events.push(frame.event);
              else if (frame.op === 'events') events.push(...frame.events);
            });
            expect(
              events.flatMap((event) => (event.kind === 'status' ? [event.status] : [])),
            ).toEqual(['spawning', 'installing', 'error']);
            expect(
              events.filter((event) => event.kind === 'status' && event.status === 'error').at(-1),
            ).toMatchObject({
              failure: {
                reason: 'connect',
                installReason: 'release-too-new',
                agentMessage: expect.stringContaining("package manager's release-date policy"),
              },
            });
            expect(held.requested('npm-dependency')).toBe(0);
          } finally {
            await manager.destroy();
          }
        },
        { dependencyPublished: '2030-01-01T00:00:00.000Z' },
      );
    }, 90_000);
  },
);

const NPX_ENTRY_HASH = '4142609e2aa780f6';
const NPX_RELAUNCH_LOG = '[acp-threads] cleared a stale npx cache entry; relaunching the agent';
const NPX_CLOSED_CLEAR_LOG =
  '[acp-threads] cleared a stale npx cache entry; the launch was closed or superseded, so the agent is not relaunched';
const NPX_JOIN_LOG =
  '[acp-threads] npx cache entry was cleared by another launch moments ago; relaunching without clearing it again';

type NpxEnoentMode =
  | 'while-entry-exists'
  | 'always'
  | 'stderr-after-stdout-eof'
  | 'held-after-stdout-eof';

function stdoutEndedMarker(entryDir: string): string {
  return join(dirname(dirname(dirname(entryDir))), 'npx-stdout-ended');
}

function npmEnoentSource(entryDir: string, mode: NpxEnoentMode): string {
  const fail =
    mode === 'stderr-after-stdout-eof'
      ? `process.stdout.end(() => setTimeout(() => process.stderr.write(lines.join('\\n'), () => process.exit(254)), 150));`
      : mode === 'held-after-stdout-eof'
        ? `process.stderr.write(lines.join('\\n'), () => process.stdout.end(() => { process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(stdoutEndedMarker(entryDir))}, ''); setTimeout(() => process.exit(254), 10_000); }));`
        : `process.stderr.write(lines.join('\\n'), () => process.exit(254));`;
  return `
const entry = ${JSON.stringify(entryDir)};
if (${mode === 'always' ? 'true' : 'existsSync(entry)'}) {
  const lines = [
    'npm error code ENOENT',
    'npm error syscall open',
    'npm error path ' + entry + '/package.json',
    'npm error errno -2',
    "npm error enoent Could not read package.json: Error: ENOENT: no such file or directory, open '" + entry + "/package.json'",
    'npm error enoent This is related to npm not being able to find a file.',
    '',
  ];
  ${fail}
} else {
  import(${JSON.stringify(pathToFileURL(EXAMPLE_AGENT).href)});
}
`;
}

function logCount(
  warn: { readonly mock: { readonly calls: readonly Parameters<PinoLogger['warn']>[] } },
  message: string,
): number {
  return warn.mock.calls.filter((call) => call[1] === message).length;
}

function hasLaunchFailureEntry(logPath: string, threadId: string): boolean {
  if (!existsSync(logPath)) return false;
  const text = readFileSync(logPath, 'utf8');
  return text.includes(`thread=${threadId}`) && text.endsWith('\n\n');
}

async function launchFailureLogSettled(
  localDir: string,
  threadId: string,
  lines: readonly { msg: string }[],
): Promise<void> {
  const settled = (): boolean =>
    hasLaunchFailureEntry(join(localDir, ACP_LAUNCH_FAILURE_LOG), threadId) ||
    lines.some((line) => line.msg.includes('launch failure log write failed'));
  if (settled()) return;
  await waitUntil(settled, 5_000, 'the launch failure log write to settle');
}

async function withNpxLaunchFixture(
  mode: NpxEnoentMode,
  run: (fixture: {
    manager: AcpThreadManager;
    agentId: string;
    entryDir: string;
    localDir: string;
    warn: ReturnType<typeof vi.spyOn>;
  }) => Promise<void>,
  options: { agentId?: string } = {},
): Promise<void> {
  await withAcquisitionHome(async (home) => {
    const localDir = tmp();
    const bin = join(home, 'bin');
    mkdirSync(bin);
    installNodeFixture(bin);
    writeRecordingNpm(bin, join(home, 'npm-probes.log'));
    const entryDir = join(home, 'npm-cache', '_npx', NPX_ENTRY_HASH);
    writeExecutable(
      join(bin, 'npx'),
      `const { existsSync } = require('node:fs');
if (process.argv.includes('--version')) {
  process.stdout.write('11.17.0\\n');
  process.exit(0);
}
${npmEnoentSource(entryDir, mode)}`,
    );
    const env = { PATH: [bin, process.env.PATH ?? ''].join(delimiter) };
    const agent = registryPackage('fixture-bootstrap', 'npx', env);
    agent.distribution.npx = { package: 'fixture-bootstrap', env };
    if (options.agentId !== undefined) agent.id = options.agentId;
    const registry = new AcpRegistry({
      localDir,
      log,
      ttlMs: 0,
      fetchImpl: async () => new Response(JSON.stringify({ agents: [agent] })),
    });
    const warn = vi.spyOn(log, 'warn');
    const manager = makeManager(home, localDir, { registry });
    await manager.init();
    try {
      await run({ manager, agentId: agent.id, entryDir, localDir, warn });
    } finally {
      await manager.destroy();
    }
  });
}

describe('launch failure diagnostics and npx cache recovery', () => {
  test('a stale npx cache entry is cleared and the launch retried once', async () => {
    await withNpxLaunchFixture(
      'while-entry-exists',
      async ({ manager, agentId, entryDir, localDir, warn }) => {
        mkdirSync(entryDir, { recursive: true });
        const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
        await waitUntil(
          () => manager.getInfo(info.threadId)?.status === 'ready',
          20_000,
          'agent ready after relaunch',
        );
        expect(existsSync(entryDir)).toBe(false);
        expect(logCount(warn, NPX_RELAUNCH_LOG)).toBe(1);
        const statuses = await statusesOf(manager, info.threadId);
        expect(statuses).not.toContain('error');
        expect(statuses).not.toContain('exited');
        expect(existsSync(join(localDir, ACP_LAUNCH_FAILURE_LOG))).toBe(false);
      },
    );
  }, 40_000);

  test('the relaunch stays silent when the npm error lands after stdout closes', async () => {
    await withNpxLaunchFixture(
      'stderr-after-stdout-eof',
      async ({ manager, agentId, entryDir, warn }) => {
        mkdirSync(entryDir, { recursive: true });
        const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
        await waitUntil(
          () => manager.getInfo(info.threadId)?.status === 'ready',
          20_000,
          'agent ready after relaunch',
        );
        expect(existsSync(entryDir)).toBe(false);
        expect(logCount(warn, NPX_RELAUNCH_LOG)).toBe(1);
        const statuses = await statusesOf(manager, info.threadId);
        expect(statuses).not.toContain('exited');
        expect(statuses).not.toContain('error');
      },
    );
  }, 40_000);

  test('a conversation closed while its launch reports a stale npx entry still clears the entry', async () => {
    await withNpxLaunchFixture(
      'held-after-stdout-eof',
      async ({ manager, agentId, entryDir, warn }) => {
        mkdirSync(entryDir, { recursive: true });
        const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
        await waitUntil(
          () => existsSync(stdoutEndedMarker(entryDir)),
          20_000,
          'the failing launch to close its stdout',
        );
        await manager.closeThread(info.threadId);
        await waitUntil(() => !existsSync(entryDir), 5_000, 'the stale entry to be cleared');
        await waitUntil(
          () => logCount(warn, NPX_CLOSED_CLEAR_LOG) === 1,
          5_000,
          'the removal to be logged',
        );
        expect(logCount(warn, NPX_RELAUNCH_LOG)).toBe(0);
      },
    );
  }, 40_000);

  test('a launch that keeps failing on the npx cache is reported after one retry', async () => {
    await withNpxLaunchFixture('always', async ({ manager, agentId, entryDir, localDir, warn }) => {
      mkdirSync(entryDir, { recursive: true });
      const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'error',
        20_000,
        'launch failure',
      );
      expect(existsSync(entryDir)).toBe(false);
      expect(logCount(warn, NPX_RELAUNCH_LOG)).toBe(1);
      const statuses = await statusesOf(manager, info.threadId);
      expect(statuses.filter((status) => status === 'error')).toHaveLength(1);
      const logPath = join(localDir, ACP_LAUNCH_FAILURE_LOG);
      await waitUntil(
        () => hasLaunchFailureEntry(logPath, info.threadId),
        5_000,
        'launch failure log entry',
      );
      const logText = readFileSync(logPath, 'utf8');
      expect(logText.match(/=== acp launch failure /g)).toHaveLength(1);
      expect(logText).toContain(
        `thread=${info.threadId} agent=${agentId} source=registry reason=connect ===\ninitialize failed:`,
      );
      expect(logText).toContain('--- stderr tail ---');
      expect(logText).toContain('npm error code ENOENT');
    });
  }, 40_000);

  test.each(['package.json', 'concurrency.lock'])(
    'an npx cache entry that still holds %s is left alone',
    async (file) => {
      await withNpxLaunchFixture(
        'while-entry-exists',
        async ({ manager, agentId, entryDir, warn }) => {
          mkdirSync(entryDir, { recursive: true });
          writeFileSync(join(entryDir, file), '');
          const info = await manager.createThread({ agent: { source: 'registry', id: agentId } });
          await waitUntil(
            () => manager.getInfo(info.threadId)?.status === 'error',
            20_000,
            'launch failure',
          );
          expect(existsSync(join(entryDir, file))).toBe(true);
          expect(logCount(warn, NPX_RELAUNCH_LOG)).toBe(0);
        },
      );
    },
    40_000,
  );

  test('an entry left alone is probed again by the next launch, not treated as cleared', async () => {
    await withNpxLaunchFixture(
      'while-entry-exists',
      async ({ manager, agentId, entryDir, warn }) => {
        mkdirSync(entryDir, { recursive: true });
        writeFileSync(join(entryDir, 'concurrency.lock'), '');
        const held = await manager.createThread({ agent: { source: 'registry', id: agentId } });
        await waitUntil(
          () => manager.getInfo(held.threadId)?.status === 'error',
          20_000,
          'launch failure while the lock is held',
        );
        expect(existsSync(join(entryDir, 'concurrency.lock'))).toBe(true);
        rmSync(join(entryDir, 'concurrency.lock'));
        const retried = await manager.createThread({ agent: { source: 'registry', id: agentId } });
        await waitUntil(
          () => manager.getInfo(retried.threadId)?.status === 'ready',
          20_000,
          'second launch ready',
        );
        expect(existsSync(entryDir)).toBe(false);
        expect(logCount(warn, NPX_RELAUNCH_LOG)).toBe(1);
        expect(logCount(warn, NPX_JOIN_LOG)).toBe(0);
      },
    );
  }, 60_000);

  test('a second launch does not delete an entry another launch just cleared', async () => {
    await withNpxLaunchFixture(
      'while-entry-exists',
      async ({ manager, agentId, entryDir, warn }) => {
        mkdirSync(entryDir, { recursive: true });
        const first = await manager.createThread({ agent: { source: 'registry', id: agentId } });
        await waitUntil(
          () => manager.getInfo(first.threadId)?.status === 'ready',
          20_000,
          'first launch ready',
        );
        expect(existsSync(entryDir)).toBe(false);
        mkdirSync(entryDir, { recursive: true });
        const second = await manager.createThread({ agent: { source: 'registry', id: agentId } });
        await waitUntil(
          () => manager.getInfo(second.threadId)?.status === 'error',
          20_000,
          'second launch failure',
        );
        expect(existsSync(entryDir)).toBe(true);
        expect(logCount(warn, NPX_RELAUNCH_LOG)).toBe(1);
        expect(logCount(warn, NPX_JOIN_LOG)).toBe(1);
      },
    );
  }, 60_000);

  test('the reinstall stays silent when the npx refusal lands after stdout closes', async () => {
    await withAcquisitionHome(async (home) => {
      const localDir = tmp();
      const bin = join(home, 'bin');
      mkdirSync(bin);
      installNodeFixture(bin);
      writeRecordingNpm(bin, join(home, 'probes.log'));
      const refusedOnce = join(home, 'refused-once');
      const descriptor = 'late-refusal-fixture@1.0.0';
      const refusal = `npm error npx canceled due to missing packages and no YES option: ${JSON.stringify([descriptor])}\n`;
      writeExecutable(
        join(bin, 'npx'),
        `const { existsSync, writeFileSync } = require('node:fs');
         const args = process.argv.slice(2);
         if (args.join(' ') === '--version' || args.includes('--call=exit 0')) process.exit(0);
         if (!existsSync(${JSON.stringify(refusedOnce)})) {
           writeFileSync(${JSON.stringify(refusedOnce)}, '');
           process.stdout.end(() => setTimeout(() => process.stderr.write(${JSON.stringify(refusal)}, () => process.exit(1)), 150));
         } else {
           import(${JSON.stringify(pathToFileURL(EXAMPLE_AGENT).href)});
         }`,
      );
      const agent = registryPackage(descriptor, 'npx', { PATH: bin });
      const registry = new AcpRegistry({
        localDir,
        log,
        fetchImpl: async () => new Response(JSON.stringify({ agents: [agent] })),
      });
      const warn = vi.spyOn(log, 'warn');
      const manager = makeManager(home, localDir, { registry });
      try {
        const info = await manager.createThread({ agent: { source: 'registry', id: agent.id } });
        await waitUntil(
          () => manager.getInfo(info.threadId)?.status === 'ready',
          20_000,
          'agent ready after reinstall',
        );
        expect(existsSync(refusedOnce)).toBe(true);
        expect(
          logCount(
            warn,
            '[acp-threads] npx refused to install a missing agent package; reinstalling it before relaunch',
          ),
        ).toBe(1);
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ package: descriptor }),
          '[acp-threads] npx refused to install a missing agent package; reinstalling it before relaunch',
        );
        const statuses = await statusesOf(manager, info.threadId);
        expect(statuses).not.toContain('exited');
        expect(statuses).not.toContain('error');
      } finally {
        await manager.destroy();
      }
    });
  }, 40_000);

  test('a session setup failure is recorded with its reason', async () => {
    const localDir = tmp();
    writeSessionFailingAgentEntry(
      localDir,
      'broken-agent',
      { code: -32603, message: 'Failed to initialize session services', data: undefined },
      'boot: loading services',
    );
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'broken-agent' } });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'error',
      15_000,
      'session setup failure',
    );
    const logPath = join(localDir, ACP_LAUNCH_FAILURE_LOG);
    await waitUntil(
      () => hasLaunchFailureEntry(logPath, info.threadId),
      5_000,
      'launch failure log entry',
    );
    const logText = readFileSync(logPath, 'utf8');
    expect(logText).toContain(
      `thread=${info.threadId} agent=broken-agent source=custom reason=session-setup ===\nsession setup failed: Failed to initialize session services`,
    );
    expect(logText).toContain('boot: loading services');
  }, 30_000);

  test('a prompt failure is not a launch failure and stays out of the log', async () => {
    const localDir = tmp();
    writeRequestingAgentEntry(
      localDir,
      'prompt-failure',
      "write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'prompt failed' } });",
    );
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'prompt-failure' } });
    const statuses: StatusEvent[] = [];
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'edit');
    await waitUntil(
      () => statuses.some((event) => event.failure?.reason === 'prompt'),
      5_000,
      'prompt failure',
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(existsSync(join(localDir, ACP_LAUNCH_FAILURE_LOG))).toBe(false);
  }, 30_000);
});

function writeTerminalAuthAgentEntry(
  localDir: string,
  id: string,
  env: Record<string, string>,
  capsFile: string,
): string {
  const agentPath = join(localDir, `${id}.mjs`);
  writeFileSync(
    agentPath,
    `
import { writeFileSync } from 'node:fs';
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
    if (msg.method === 'initialize') {
      writeFileSync(${JSON.stringify(capsFile)}, JSON.stringify(msg.params.clientCapabilities ?? {}));
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          authMethods: [
            { type: 'terminal', id: 'cli-login', name: 'CLI login', args: ['login'], env: { FROM_METHOD: '1' } },
          ],
        },
      });
    } else if (msg.method === 'session/new') {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'sign in required' } });
    } else if (msg.id !== undefined) {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`,
  );
  writeFileSync(
    join(localDir, 'acp-agents.json'),
    JSON.stringify([{ id, name: `Fake ${id}`, command: 'node', args: [agentPath], env }]),
  );
  return agentPath;
}

describe('terminal sign-in methods', () => {
  test('the persisted method only flags the launch, and the live launch carries the env', async () => {
    const localDir = tmp();
    const capsFile = join(localDir, 'caps.json');
    const agentPath = writeTerminalAuthAgentEntry(
      localDir,
      'term-auth',
      { FIXTURE_HOME: '/tmp/fixture-home' },
      capsFile,
    );
    const manager = makeManager(tmp(), localDir, { terminalAuthAvailable: true });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'term-auth' } });
    const statuses: StatusEvent[] = [];
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(
      () => statuses.some((event) => event.status === 'auth_required'),
      15_000,
      'sign in',
    );
    const failure = [...statuses]
      .reverse()
      .find((event) => event.status === 'auth_required')?.failure;
    expect(failure?.authMethods).toEqual([
      {
        id: 'cli-login',
        name: 'CLI login',
        kind: 'terminal',
        terminalLaunchAvailable: true,
      },
    ]);
    expect(JSON.stringify(failure)).not.toContain('fixture-home');
    expect(manager.terminalAuthLaunch(info.threadId, 'cli-login')).toEqual({
      executable: 'node',
      args: [agentPath, 'login'],
      env: { FIXTURE_HOME: '/tmp/fixture-home', FROM_METHOD: '1' },
      pathPrepend: [],
    });
    expect(() => manager.terminalAuthLaunch(info.threadId, 'missing')).toThrow(
      'no terminal sign-in',
    );
    expect(JSON.parse(readFileSync(capsFile, 'utf8'))).toMatchObject({ auth: { terminal: true } });
  }, 20_000);

  test('a catalog npx agent installed by OK signs in through npx -y and its pinned package', async () => {
    await withAcquisitionHome(async (home) => {
      const localDir = tmp();
      const agentPath = writeTerminalAuthAgentEntry(
        localDir,
        'term-auth',
        {},
        join(localDir, 'caps.json'),
      );
      const bin = join(home, 'bin');
      mkdirSync(bin);
      installNodeFixture(bin);
      writeRecordingNpm(bin, join(home, 'probes.log'));
      const invocationLog = join(home, 'npx-invocations.log');
      writeExecutable(
        join(bin, 'npx'),
        `const args = process.argv.slice(2);
         if (args.join(' ') === '--version') process.exit(0);
         require('node:fs').appendFileSync(${JSON.stringify(invocationLog)}, JSON.stringify(args) + '\\n');
         if (args.includes('--call=exit 0')) process.exit(0);
         import(${JSON.stringify(pathToFileURL(agentPath).href)});`,
      );
      const descriptor = 'terminal-sign-in-fixture@4.0.0';
      const agent = registryPackage(descriptor, 'npx', { PATH: bin });
      const registry = new AcpRegistry({
        localDir,
        log,
        fetchImpl: async () => new Response(JSON.stringify({ agents: [agent] })),
      });
      const manager = makeManager(home, localDir, { registry, terminalAuthAvailable: true });

      const info = await manager.createThread({ agent: { source: 'registry', id: agent.id } });
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'auth_required',
        20_000,
        'sign in',
      );

      const invocations = launchesIn(invocationLog).map((line) => JSON.parse(line) as string[]);
      expect(invocations).toContainEqual(
        expect.arrayContaining([`--package=${descriptor}`, '--call=exit 0']),
      );
      expect(manager.terminalAuthLaunch(info.threadId, 'cli-login').args).toEqual([
        '-y',
        descriptor,
        '--version',
        'login',
      ]);
    });
  }, 30_000);

  test('a host without a terminal does not advertise terminal sign-in', async () => {
    const localDir = tmp();
    const capsFile = join(localDir, 'caps.json');
    writeTerminalAuthAgentEntry(localDir, 'term-auth', {}, capsFile);
    const manager = makeManager(tmp(), localDir);
    const info = await manager.createThread({ agent: { source: 'custom', id: 'term-auth' } });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'auth_required',
      15_000,
      'sign in',
    );
    expect(JSON.parse(readFileSync(capsFile, 'utf8'))).not.toHaveProperty('auth');
  }, 20_000);
});

describe('attachment directory session grants', () => {
  test.each(['resume', 'load'] as const)(
    'staged directory stays unchanged across session/new and session/%s after restart',
    async (method) => {
      const contentDir = realpathSync(tmp());
      const localDir = tmp();
      const globalDir = realpathSync(tmp());
      const draftId = crypto.randomUUID();
      const directory = join(globalDir, 'uploads', draftId);
      mkdirSync(directory, { recursive: true });
      const sessionLog = join(localDir, 'session-options.jsonl');
      writeResumableAgentEntry(localDir, 'directory-agent', {
        FAKE_CAPS: `${method},directories`,
        FAKE_SESSION_LOG: sessionLog,
      });
      const manager = makeManager(contentDir, localDir, { globalDir });
      await manager.init();
      const info = await manager.createThread({
        agent: { source: 'custom', id: 'directory-agent' },
        attachmentDraftId: draftId,
        prompt: 'keep this thread',
      });
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
      await waitUntil(
        () =>
          manager.listThreads().find((t) => t.threadId === info.threadId)?.title ===
          'keep this thread',
        15_000,
        'turn',
      );
      expect(manager.getInfo(info.threadId)?.attachmentDraftId).toBe(draftId);
      await manager.closeThread(info.threadId);
      await manager.destroy();
      const next = makeManager(contentDir, localDir, { globalDir });
      await next.init();
      expect(next.getInfo(info.threadId)?.attachmentDraftId).toBe(draftId);
      await next.resumeThread(info.threadId);
      expect(
        readFileSync(sessionLog, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
      ).toEqual([
        {
          method: 'session/new',
          params: {
            cwd: contentDir,
            mcpServers: expect.any(Array),
            additionalDirectories: [directory, join(globalDir, 'chat-context', info.threadId)],
          },
        },
        {
          method: `session/${method}`,
          params: {
            sessionId: 'sess-fixed',
            cwd: contentDir,
            mcpServers: expect.any(Array),
            additionalDirectories: [directory, join(globalDir, 'chat-context', info.threadId)],
          },
        },
      ]);
    },
    45_000,
  );

  test.each(['resume', 'load'] as const)(
    'a thread whose stored grant names the folder an earlier version staged into is also granted its uploads folder on session/%s',
    async (method) => {
      const contentDir = realpathSync(tmp());
      const localDir = tmp();
      const globalDir = realpathSync(tmp());
      const draftId = crypto.randomUUID();
      const earlierFolder = join(globalDir, 'chat-attachments', draftId);
      const uploadsFolder = join(globalDir, 'uploads', draftId);
      mkdirSync(earlierFolder, { recursive: true });
      const sessionLog = join(localDir, 'session-options.jsonl');
      writeResumableAgentEntry(localDir, 'earlier-agent', {
        FAKE_CAPS: `${method},directories`,
        FAKE_SESSION_LOG: sessionLog,
      });
      const manager = makeManager(contentDir, localDir, { globalDir });
      await manager.init();
      const info = await manager.createThread({
        agent: { source: 'custom', id: 'earlier-agent' },
        attachmentDraftId: draftId,
        prompt: 'keep this thread',
      });
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
      await waitUntil(
        () =>
          manager.listThreads().find((t) => t.threadId === info.threadId)?.title ===
          'keep this thread',
        15_000,
        'turn',
      );
      await manager.closeThread(info.threadId);
      await manager.destroy();
      const metaPath = join(globalDir, 'threads', `${info.threadId}.meta.json`);
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      expect(meta.info.attachmentDraftId).toBe(draftId);
      meta.additionalDirectories = [earlierFolder];
      writeFileSync(metaPath, JSON.stringify(meta));
      const next = makeManager(contentDir, localDir, { globalDir });
      await next.init();
      await next.resumeThread(info.threadId);
      const reopened = readFileSync(sessionLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((call) => call.method === `session/${method}`);
      expect(reopened).toHaveLength(1);
      expect([...(reopened[0]?.params.additionalDirectories ?? [])].sort()).toEqual(
        [earlierFolder, uploadsFolder, join(globalDir, 'chat-context', info.threadId)].sort(),
      );
    },
    45_000,
  );
});

describe('attachment directory session history', () => {
  test.each(['incapable', 'historical'] as const)(
    '%s threads do not gain grants when a capable agent resumes them',
    async (origin) => {
      const contentDir = realpathSync(tmp());
      const localDir = tmp();
      const globalDir = realpathSync(tmp());
      const sessionLog = join(localDir, 'session-options.jsonl');
      writeResumableAgentEntry(localDir, 'history-agent', {
        FAKE_CAPS: origin === 'incapable' ? 'resume' : 'resume,directories',
        FAKE_SESSION_LOG: sessionLog,
      });
      const manager = makeManager(contentDir, localDir, { globalDir });
      await manager.init();
      const info = await manager.createThread({
        agent: { source: 'custom', id: 'history-agent' },
        ...(origin === 'incapable' ? { attachmentDraftId: crypto.randomUUID() } : {}),
        prompt: 'keep history',
      });
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
      await manager.closeThread(info.threadId);
      await manager.destroy();
      if (origin === 'historical') {
        const path = join(globalDir, 'threads', `${info.threadId}.meta.json`);
        const meta = JSON.parse(readFileSync(path, 'utf8'));
        delete meta.additionalDirectories;
        writeFileSync(path, JSON.stringify(meta));
      }
      writeResumableAgentEntry(localDir, 'history-agent', {
        FAKE_CAPS: 'resume,directories',
        FAKE_SESSION_LOG: sessionLog,
      });
      const next = makeManager(contentDir, localDir, { globalDir });
      await next.init();
      await next.resumeThread(info.threadId);
      const calls = readFileSync(sessionLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(calls.map((call) => call.method)).toEqual(['session/new', 'session/resume']);
      const contextFolder = join(globalDir, 'chat-context', info.threadId);
      if (origin === 'incapable') {
        expect(calls[0]?.params).not.toHaveProperty('additionalDirectories');
        expect(calls[1]?.params.additionalDirectories).toEqual([contextFolder]);
      } else {
        for (const call of calls) {
          expect(call.params.additionalDirectories).toEqual([contextFolder]);
        }
      }
    },
    45_000,
  );

  test('two new threads grant only their own folder without logging either path', async () => {
    const localDir = tmp();
    const globalDir = realpathSync(tmp());
    const sessionLog = join(localDir, 'session-options.jsonl');
    const logs: { obj: Record<string, unknown>; msg: string }[] = [];
    writeResumableAgentEntry(localDir, 'private-grants', {
      FAKE_CAPS: 'directories',
      FAKE_SESSION_LOG: sessionLog,
    });
    const manager = makeManager(realpathSync(tmp()), localDir, {
      globalDir,
      log: capturingLog(logs),
    });
    await manager.init();
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    const threads: { draftId: string; threadId: string }[] = [];
    for (const draftId of ids) {
      const info = await manager.createThread({
        agent: { source: 'custom', id: 'private-grants' },
        attachmentDraftId: draftId,
      });
      threads.push({ draftId, threadId: info.threadId });
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    }
    const calls = readFileSync(sessionLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(calls.map((call) => call.params.additionalDirectories)).toEqual(
      threads.map(({ draftId, threadId }) => [
        join(globalDir, 'uploads', draftId),
        join(globalDir, 'chat-context', threadId),
      ]),
    );
    expect(logs.some((entry) => entry.msg.includes('agent ready'))).toBe(true);
    for (const id of ids) expect(JSON.stringify(logs)).not.toContain(id);
    expect(JSON.stringify(logs)).not.toContain(join(globalDir, 'uploads'));
    expect(JSON.stringify(logs)).not.toContain(join(globalDir, 'chat-context'));
  }, 45_000);
});

test.each(['session/new', 'session/resume'] as const)(
  '%s errors keep attachment diagnostics in the transcript without leaking paths into logs',
  async (method) => {
    const contentDir = realpathSync(tmp());
    const localDir = tmp();
    const globalDir = realpathSync(tmp());
    const draftId = crypto.randomUUID();
    const directory = join(globalDir, 'uploads', draftId);
    const nonce = 'private-attachment-nonce.pdf';
    const message = `cannot use ${join(directory, nonce)}`;
    const logger = fileSinkLogger('session-grant-privacy', localDir);
    writeResumableAgentEntry(localDir, 'refused-session', {
      FAKE_CAPS: 'resume,directories',
      FAKE_SESSION_ERROR_METHOD: method,
      FAKE_SESSION_ERROR: message,
    });
    const manager = makeManager(contentDir, localDir, { globalDir, log: logger });
    await manager.init();
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'refused-session' },
      attachmentDraftId: draftId,
      prompt: 'keep thread',
    });
    let observed = manager;
    if (method === 'session/resume') {
      await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
      await manager.closeThread(info.threadId);
      await manager.destroy();
      observed = makeManager(contentDir, localDir, { globalDir, log: logger });
      await observed.init();
      await expect(observed.resumeThread(info.threadId)).rejects.toThrow(message);
    }
    await waitUntil(
      () =>
        observed.getInfo(info.threadId)?.status === (method === 'session/new' ? 'error' : 'exited'),
      15_000,
      'failure settled',
    );
    const events: ThreadEvent[] = [];
    await observed.subscribe(info.threadId, 0, (frame) => {
      if (frame.op === 'events') events.push(...frame.events);
      if (frame.op === 'event') events.push(frame.event);
    });
    expect(JSON.stringify(events)).toContain(nonce);
    const failureMarker =
      method === 'session/new' ? 'thread failure status' : 'resume rejected by the agent';
    const logPath = logsCurrentPath(localDir);
    await waitUntil(
      () =>
        existsSync(logPath) &&
        readFileSync(logPath, 'utf8')
          .split('\n')
          .slice(0, -1)
          .some((line) => line.includes(info.threadId) && line.includes(failureMarker)),
      5_000,
      'persisted session failure record',
    );
    const text = readFileSync(logsCurrentPath(localDir), 'utf8');
    expect(text).toContain(
      method === 'session/new' ? 'thread failure status' : 'resume rejected by the agent',
    );
    expect(text).not.toContain(nonce);
    expect(text).not.toContain(directory);
    if (method === 'session/new') {
      const failureLog = join(localDir, ACP_LAUNCH_FAILURE_LOG);
      await waitUntil(
        () => hasLaunchFailureEntry(failureLog, info.threadId),
        5_000,
        'failure record',
      );
      const saved = readFileSync(failureLog, 'utf8');
      expect(saved).toContain('reason=session-setup');
      expect(saved).not.toContain(nonce);
      expect(saved).not.toContain(directory);
    }
  },
  45_000,
);

test.each(['resume', 'load'] as const)(
  'a reopened attachment session refuses a lost directory capability before session/%s',
  async (method) => {
    const contentDir = realpathSync(tmp());
    const localDir = tmp();
    const globalDir = realpathSync(tmp());
    const draftId = crypto.randomUUID();
    const directory = join(globalDir, 'uploads', draftId);
    mkdirSync(directory, { recursive: true });
    const log = join(localDir, 'downgrade-sessions.jsonl');
    writeResumableAgentEntry(localDir, 'downgrade-agent', {
      FAKE_CAPS: `${method},directories`,
      FAKE_SESSION_LOG: log,
    });
    const first = makeManager(contentDir, localDir, { globalDir });
    await first.init();
    const info = await first.createThread({
      agent: { source: 'custom', id: 'downgrade-agent' },
      attachmentDraftId: draftId,
      prompt: 'keep this grant',
    });
    await waitUntil(() => first.getInfo(info.threadId)?.status === 'ready', 15000, 'ready');
    await first.closeThread(info.threadId);
    await first.destroy();
    writeResumableAgentEntry(localDir, 'downgrade-agent', {
      FAKE_CAPS: method,
      FAKE_SESSION_LOG: log,
    });
    const next = makeManager(contentDir, localDir, { globalDir });
    await next.init();
    await expect(next.resumeThread(info.threadId)).rejects.toThrow(
      'additional attachment directories',
    );
    expect(
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).method),
    ).toEqual(['session/new']);
    expect(
      JSON.parse(readFileSync(join(globalDir, 'threads', `${info.threadId}.meta.json`), 'utf8'))
        .additionalDirectories,
    ).toEqual([directory]);
  },
  45000,
);

test('a retried attachment chat refuses a lost directory capability before session/new', async () => {
  const contentDir = realpathSync(tmp());
  const localDir = tmp();
  const globalDir = realpathSync(tmp());
  const draftId = crypto.randomUUID();
  mkdirSync(join(globalDir, 'uploads', draftId), { recursive: true });
  const log = join(localDir, 'retry-downgrade-sessions.jsonl');
  writeResumableAgentEntry(localDir, 'retry-downgrade-agent', {
    FAKE_CAPS: 'resume,directories',
    FAKE_SESSION_LOG: log,
    FAIL_PROMPT: '1',
  });
  const manager = makeManager(contentDir, localDir, { globalDir });
  await manager.init();
  const info = await manager.createThread({
    agent: { source: 'custom', id: 'retry-downgrade-agent' },
    attachmentDraftId: draftId,
    prompt: 'fail this prompt',
  });
  await waitUntil(
    () => manager.getInfo(info.threadId)?.status === 'error',
    15_000,
    'prompt failure',
  );
  writeResumableAgentEntry(localDir, 'retry-downgrade-agent', {
    FAKE_CAPS: 'resume',
    FAKE_SESSION_LOG: log,
  });

  await expect(manager.retryThread(info.threadId)).rejects.toThrow(
    'session setup failed: This agent no longer supports additional attachment directories.',
  );

  expect(
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).method),
  ).toEqual(['session/new']);
  const events: ThreadEvent[] = [];
  await manager.subscribe(info.threadId, 0, (frame) => {
    if (frame.op === 'events') events.push(...frame.events);
    if (frame.op === 'event') events.push(frame.event);
  });
  expect(events.findLast((event) => event.kind === 'status')).toMatchObject({
    status: 'error',
    failure: {
      reason: 'session-setup',
      agentMessage: 'This agent no longer supports additional attachment directories.',
    },
  });
}, 45_000);

test('automatic attachment filesystem and exit diagnostics omit private paths while transcript errors remain', async () => {
  const contentDir = realpathSync(tmp());
  const localDir = tmp();
  const globalDir = realpathSync(tmp());
  const nonce = 'attachment-private-log-nonce.pdf';
  const path = join(realpathSync(tmp()), nonce);
  const exitTrigger = join(localDir, 'release-exit');
  const logger = fileSinkLogger('attachment-diagnostic-privacy', localDir);
  writeRequestingAgentEntry(
    localDir,
    'privacy-agent',
    `
    for (const method of ['fs/read_text_file','fs/write_text_file']) {
      try {await request(method,{path:${JSON.stringify(path)},content:'private'});}
      catch (error) {notify({sessionUpdate:'agent_message_chunk',content:{type:'text',text:method+':'+error.message}});}
    }
    const fs = await import('node:fs');
    const watcher = fs.watch(${JSON.stringify(localDir)}, () => {
      if (!fs.existsSync(${JSON.stringify(exitTrigger)})) return;
      watcher.close();
      process.stderr.write(${JSON.stringify(`cannot read ${path}\n`)}, () => process.exit(7));
    });
    finish();
  `,
  );
  const manager = makeManager(contentDir, localDir, { globalDir, log: logger });
  await manager.init();
  const info = await manager.createThread({
    agent: { source: 'custom', id: 'privacy-agent' },
    attachmentDraftId: crypto.randomUUID(),
  });
  const events: ThreadEvent[] = [];
  await manager.subscribe(info.threadId, 0, (frame) => {
    if (frame.op === 'events') events.push(...frame.events);
    if (frame.op === 'event') events.push(frame.event);
  });
  await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15000, 'ready');
  manager.sendPrompt(info.threadId, 'diagnose the file');
  await waitUntil(
    () =>
      JSON.stringify(events).includes('fs/write_text_file:') &&
      manager.getInfo(info.threadId)?.status === 'ready',
    15000,
    'file errors in transcript',
  );
  writeFileSync(exitTrigger, 'exit');
  await waitUntil(() => manager.getInfo(info.threadId)?.status === 'exited', 15000, 'exited');
  await waitUntil(
    () =>
      existsSync(logsCurrentPath(localDir)) &&
      readFileSync(logsCurrentPath(localDir), 'utf8')
        .split('\n')
        .slice(0, -1)
        .some((line) => line.includes('agent exited unexpectedly')),
    5000,
    'persisted exit diagnostic',
  );
  const recorded = readFileSync(logsCurrentPath(localDir), 'utf8');
  expect(recorded).toContain('agent file read failed');
  expect(recorded).toContain('agent file write failed');
  expect(recorded).not.toContain(nonce);
  expect(recorded).not.toContain(path);
  expect(JSON.stringify(events)).toContain('fs/read_text_file:');
  expect(JSON.stringify(events)).toContain('fs/write_text_file:');
}, 45000);

describe('AcpThreadManager update hold', () => {
  type Collected = Array<{ seq: number; event: ThreadEvent }>;
  type UserMessage = Extract<ThreadEvent, { kind: 'user_message' }>;
  const collect = (into: Collected) => (frame: ThreadServerFrame) => {
    if (frame.op === 'event') into.push({ seq: frame.seq, event: frame.event });
    if (frame.op === 'events') {
      for (const [i, event] of frame.events.entries()) {
        into.push({ seq: frame.fromSeq + i, event });
      }
    }
  };
  const HOLD_AGENT = 'hold-agent';

  function fakeUpdateHold(): {
    signal: UpdateHoldSignal;
    start: () => void;
    release: () => void;
  } {
    const listeners = new Set<() => void>();
    const holdListeners = new Set<() => void>();
    const signal = {
      holding: false,
      onHold(listener: () => void): () => void {
        holdListeners.add(listener);
        return () => holdListeners.delete(listener);
      },
      onRelease(listener: () => void): () => void {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    return {
      signal,
      start: () => {
        signal.holding = true;
        for (const listener of holdListeners) listener();
      },
      release: () => {
        signal.holding = false;
        for (const listener of listeners) listener();
      },
    };
  }

  function manualClock(): UpdateHoldClock & { advance: (ms: number) => void } {
    let now = 0;
    const timers = new Set<{ at: number; run: () => void }>();
    return {
      now: () => now,
      defer(run, ms) {
        const timer = { at: now + ms, run };
        timers.add(timer);
        return () => timers.delete(timer);
      },
      advance(ms) {
        now += ms;
        for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
          if (timer.at > now || !timers.delete(timer)) continue;
          timer.run();
        }
      },
    };
  }

  interface HoldFiles {
    prompts: string;
    audiences: string;
    notes: string;
    releaseTurn: string;
    finishTool: string;
    actions: string;
    sessions: string;
    exitOnNote: string;
    rejectNote: string;
  }

  function holdFiles(localDir: string): HoldFiles {
    return {
      prompts: join(localDir, 'prompts.ndjson'),
      audiences: join(localDir, 'audiences.ndjson'),
      notes: join(localDir, 'notes.ndjson'),
      releaseTurn: join(localDir, 'release-turn'),
      finishTool: join(localDir, 'finish-tool'),
      actions: join(localDir, 'actions.log'),
      sessions: join(localDir, 'sessions.log'),
      exitOnNote: join(localDir, 'exit-on-note'),
      rejectNote: join(localDir, 'reject-note'),
    };
  }

  function writeHoldAgent(
    localDir: string,
    opening: 'resume' | 'load' | 'never-again' | 'as-written' = 'resume',
  ): HoldFiles {
    const files = holdFiles(localDir);
    const openBody = `
  const fs = await import('node:fs');
  fs.appendFileSync(${JSON.stringify(files.sessions)}, msg.method + '\\n');
  if (msg.method === 'session/load') {
    for (const line of fs.existsSync(${JSON.stringify(files.prompts)}) ? fs.readFileSync(${JSON.stringify(files.prompts)}, 'utf8').split('\\n').filter(Boolean) : []) {
      notify({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: JSON.parse(line) } });
    }
  }
  write({ jsonrpc: '2.0', id: msg.id, result: {} });
`;
    const agentPath = join(localDir, `${HOLD_AGENT}.mjs`);
    writeRequestingAgentScript(
      agentPath,
      `
  const fs = await import('node:fs');
  const blocks = msg.params.prompt ?? [];
  const forAssistant = (b) => JSON.stringify(b.annotations?.audience) === '["assistant"]';
  const userBlocks = blocks.filter((b) => !forAssistant(b));
  const text = (userBlocks.length > 0 ? userBlocks : blocks).map((b) => b.text ?? '').join('');
  const typed = text.split('\\n\\n').at(-1);
  fs.appendFileSync(${JSON.stringify(files.notes)}, JSON.stringify(blocks.filter(forAssistant).map((b) => b.text ?? '')) + '\\n');
  fs.appendFileSync(${JSON.stringify(files.prompts)}, JSON.stringify(typed) + '\\n');
  const audiences = (msg.params.prompt ?? []).map((b) => b.annotations?.audience ?? null);
  fs.appendFileSync(${JSON.stringify(files.audiences)}, JSON.stringify(audiences) + '\\n');
  if (blocks.length > 0 && blocks.every(forAssistant) && fs.existsSync(${JSON.stringify(files.exitOnNote)})) process.exit(1);
  if (blocks.length > 0 && blocks.every(forAssistant) && fs.existsSync(${JSON.stringify(files.rejectNote)})) {
    write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'note refused' } });
    return;
  }
  const say = (said) =>
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: said } });
  const pause = () => new Promise((r) => setTimeout(r, 20));
  const untilCancelled = async () => {
    while (!cancelled) await pause();
    finishCancelled();
  };
  say('ran:' + typed + ';');
  if (typed.includes('WAIT')) {
    while (!fs.existsSync(${JSON.stringify(files.releaseTurn)})) {
      if (cancelled) return finishCancelled();
      await pause();
    }
  }
  if (typed.includes('TOOL')) {
    notify({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Run it', status: 'in_progress' });
    while (!fs.existsSync(${JSON.stringify(files.finishTool)})) await pause();
    fs.appendFileSync(${JSON.stringify(files.actions)}, 'ran; cancelled-before-done=' + cancelled + '\\n');
    notify({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' });
    return untilCancelled();
  }
  if (typed.includes('STUCK')) {
    notify({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Never ends', status: 'in_progress' });
    return untilCancelled();
  }
  if (typed.includes('PARALLEL')) {
    notify({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Run it', status: 'in_progress' });
    notify({ sessionUpdate: 'tool_call', toolCallId: 'tool-2', title: 'Write it', status: 'pending' });
    await request('session/request_permission', {
      toolCall: { toolCallId: 'tool-2', title: 'Write it', kind: 'edit' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    return untilCancelled();
  }
  if (typed.includes('ASK')) {
    notify({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Write it', status: 'pending' });
    await request('session/request_permission', {
      toolCall: { toolCallId: 'tool-1', title: 'Write it', kind: 'edit' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    return untilCancelled();
  }
  const askForm = () =>
    request('elicitation/create', {
      mode: 'form',
      toolCallId: 'tool-1',
      message: 'Which parser?',
      requestedSchema: { type: 'object', properties: { name: { type: 'string' } } },
    });
  if (typed.includes('FORM')) {
    notify({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Ask you', status: 'in_progress' });
    await askForm();
    return untilCancelled();
  }
  if (typed.includes('LATE')) {
    notify({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Read it', status: 'completed' });
    while (!cancelled) await pause();
    await askForm();
    return finishCancelled();
  }
  if (typed.includes('BACKGROUND')) {
    await request('terminal/create', {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
    });
  }
  finish();
`,
      opening === 'resume'
        ? { resumable: true, resumeBody: openBody }
        : opening === 'load'
          ? { loadable: true, loadBody: openBody }
          : {},
    );
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([{ id: HOLD_AGENT, name: 'Hold Agent', command: 'node', args: [agentPath] }]),
    );
    return files;
  }

  const promptsSeen = (files: HoldFiles): string[] =>
    existsSync(files.prompts)
      ? readFileSync(files.prompts, 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => JSON.parse(line) as string)
      : [];

  const audiencesSeen = (files: HoldFiles): unknown[] =>
    readFileSync(files.audiences, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as unknown);

  const notesSeen = (files: HoldFiles): string[][] =>
    readFileSync(files.notes, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as string[]);

  const savedMeta = (localDir: string, threadId: string): PersistedThreadMeta =>
    JSON.parse(
      readFileSync(join(localDir, 'threads', `${threadId}.meta.json`), 'utf8'),
    ) as PersistedThreadMeta;

  const queued = (manager: AcpThreadManager, threadId: string): string[] =>
    (manager.getInfo(threadId)?.queue ?? []).map((m) => m.content);

  const idleAndReady = (manager: AcpThreadManager, threadId: string): boolean =>
    manager.getInfo(threadId)?.status === 'ready' && !internals(manager).turnActive(threadId);

  async function transcript(manager: AcpThreadManager, threadId: string): Promise<Collected> {
    const events: Collected = [];
    const sink = collect(events);
    await manager.subscribe(threadId, 0, sink);
    manager.unsubscribe(threadId, sink);
    return events;
  }

  const userMessagesIn = (events: Collected): Array<{ seq: number; event: UserMessage }> =>
    events.filter((e): e is { seq: number; event: UserMessage } => e.event.kind === 'user_message');

  interface HeldRig {
    relaunched: (holding?: 'holding') => Promise<HeldRig>;
    startNextManager: () => Promise<HeldRig>;
    manager: AcpThreadManager;
    hold: ReturnType<typeof fakeUpdateHold>;
    files: HoldFiles;
    contentDir: string;
    localDir: string;
    readyChat: () => Promise<string>;
  }

  async function heldRig(
    extra?: Parameters<typeof makeManager>[2],
    agent: Parameters<typeof writeHoldAgent>[1] = 'resume',
    dirs = { contentDir: tmp(), localDir: tmp() },
    holding?: 'holding',
  ): Promise<HeldRig> {
    const { contentDir, localDir } = dirs;
    const files = agent === 'as-written' ? holdFiles(localDir) : writeHoldAgent(localDir, agent);
    const hold = fakeUpdateHold();
    if (holding === 'holding') hold.start();
    const manager = makeManager(contentDir, localDir, {
      projectSkillSourceDir: null,
      updateHold: hold.signal,
      ...extra,
    });
    await manager.init();
    return {
      relaunched: async (holdingAtStart) => {
        await manager.destroy();
        return heldRig(extra, 'as-written', dirs, holdingAtStart);
      },
      startNextManager: () => heldRig(extra, 'as-written', dirs),
      manager,
      hold,
      files,
      contentDir,
      localDir,
      readyChat: async () => {
        const info = await manager.createThread({ agent: { source: 'custom', id: HOLD_AGENT } });
        await waitUntil(() => idleAndReady(manager, info.threadId), 15_000, 'a ready chat');
        return info.threadId;
      },
    };
  }

  async function turnRunning(rig: HeldRig, threadId: string, prompt: string): Promise<void> {
    rig.manager.sendPrompt(threadId, prompt);
    await waitUntil(
      () => promptsSeen(rig.files).includes(prompt),
      10_000,
      `the agent to receive "${prompt}"`,
    );
  }

  async function toolRunning(rig: HeldRig, threadId: string, prompt: string): Promise<void> {
    const live: Collected = [];
    const sink = collect(live);
    await rig.manager.subscribe(threadId, 0, sink);
    try {
      await turnRunning(rig, threadId, prompt);
      await waitUntil(
        () =>
          live.some(
            (e) =>
              e.event.kind === 'session_update' && e.event.update.sessionUpdate === 'tool_call',
          ),
        10_000,
        'the tool call to be reported',
      );
    } finally {
      rig.manager.unsubscribe(threadId, sink);
    }
  }

  interface HeldStart {
    threadId: string;
    held: string[];
    resendsFirstMessage?: true;
  }

  const startPoints: Array<[string, (rig: HeldRig) => Promise<HeldStart>]> = [
    [
      'prompts sent to an idle chat',
      async (rig) => {
        const threadId = await rig.readyChat();
        rig.hold.start();
        rig.manager.sendPrompt(threadId, 'one');
        rig.manager.sendPrompt(threadId, 'two');
        return { threadId, held: ['one', 'two'] };
      },
    ],
    [
      'a steer sent to an idle chat',
      async (rig) => {
        const threadId = await rig.readyChat();
        rig.hold.start();
        rig.manager.sendPrompt(threadId, 'typed first');
        rig.manager.steerPrompt(threadId, 'steer');
        return { threadId, held: ['steer', 'typed first'] };
      },
    ],
    [
      'a queued message sent now',
      async (rig) => {
        const threadId = await rig.readyChat();
        rig.hold.start();
        rig.manager.sendPrompt(threadId, 'first');
        rig.manager.sendPrompt(threadId, 'jumps ahead');
        const jumper = rig.manager.getInfo(threadId)?.queue?.[1];
        if (jumper === undefined) throw new Error('the second message was not queued');
        expect(rig.manager.sendQueuedNow(threadId, jumper.id)).toBe(true);
        return { threadId, held: ['jumps ahead', 'first'] };
      },
    ],
    [
      'a queued message that is edited and unheld',
      async (rig) => {
        const threadId = await rig.readyChat();
        rig.hold.start();
        rig.manager.sendPrompt(threadId, 'draft');
        const draft = rig.manager.getInfo(threadId)?.queue?.[0];
        if (draft === undefined) throw new Error('the draft was not queued');
        rig.manager.holdQueued(threadId, draft.id, true);
        rig.manager.editQueued(threadId, draft.id, 'final');
        rig.manager.holdQueued(threadId, draft.id, false);
        return { threadId, held: ['final'] };
      },
    ],
    [
      'the next queued message when the running turn ends',
      async (rig) => {
        const threadId = await rig.readyChat();
        await turnRunning(rig, threadId, 'WAIT running');
        rig.manager.sendPrompt(threadId, 'queued behind it');
        rig.hold.start();
        writeFileSync(rig.files.releaseTurn, 'go');
        await waitUntil(() => idleAndReady(rig.manager, threadId), 10_000, 'the turn to end');
        return { threadId, held: ['queued behind it'] };
      },
    ],
    [
      'a steer waiting behind a cancel when its turn ends',
      async (rig) => {
        const threadId = await rig.readyChat();
        await turnRunning(rig, threadId, 'WAIT running');
        rig.manager.sendPrompt(threadId, 'queued behind it');
        rig.manager.steerPrompt(threadId, 'steered');
        expect(internals(rig.manager).turnKind(threadId)).toBe('steering');
        rig.hold.start();
        await waitUntil(() => idleAndReady(rig.manager, threadId), 10_000, 'the turn to end');
        return { threadId, held: ['steered', 'queued behind it'] };
      },
    ],
    [
      'a steer sent while a turn is running',
      async (rig) => {
        const threadId = await rig.readyChat();
        await turnRunning(rig, threadId, 'WAIT running');
        rig.hold.start();
        rig.manager.steerPrompt(threadId, 'steer now');
        expect(internals(rig.manager).turnKind(threadId)).toBe('running');
        writeFileSync(rig.files.releaseTurn, 'go');
        await waitUntil(() => idleAndReady(rig.manager, threadId), 10_000, 'the turn to end');
        return { threadId, held: ['steer now'] };
      },
    ],
    [
      'the first message of a new chat',
      async (rig) => {
        rig.hold.start();
        const info = await rig.manager.createThread({
          agent: { source: 'custom', id: HOLD_AGENT },
          prompt: 'hello',
        });
        await waitUntil(
          () => queued(rig.manager, info.threadId).length === 1,
          15_000,
          'the first message to be held',
        );
        return { threadId: info.threadId, held: ['hello'], resendsFirstMessage: true };
      },
    ],
    [
      'the first message of a resumed chat',
      async (rig) => {
        const threadId = await rig.readyChat();
        rig.manager.sendPrompt(threadId, 'before the close');
        await waitUntil(
          () => promptsSeen(rig.files).length === 1 && idleAndReady(rig.manager, threadId),
          10_000,
          'the first turn',
        );
        await rig.manager.closeThread(threadId);
        rig.hold.start();
        await rig.manager.resumeThread(threadId, 'welcome back');
        await waitUntil(
          () => queued(rig.manager, threadId).length === 1,
          15_000,
          'the resume message to be held',
        );
        return { threadId, held: ['welcome back'], resendsFirstMessage: true };
      },
    ],
  ];

  test.each(startPoints)(
    'holds %s, saves it, and sends it once after the release',
    async (_name, start) => {
      const rig = await heldRig();
      const { threadId, held, resendsFirstMessage } = await start(rig);
      const sentBeforeHold = promptsSeen(rig.files);

      expect(queued(rig.manager, threadId)).toEqual(held);
      expect(idleAndReady(rig.manager, threadId)).toBe(true);
      await internals(rig.manager).persisted(threadId);
      expect(
        savedMeta(rig.localDir, threadId).afterUpdate?.messages?.map((m) => m.content),
      ).toEqual(held);

      rig.hold.release();
      await waitUntil(
        () =>
          promptsSeen(rig.files).length >= sentBeforeHold.length + held.length &&
          idleAndReady(rig.manager, threadId),
        20_000,
        'the held messages to be sent',
      );
      expect(promptsSeen(rig.files)).toEqual([...sentBeforeHold, ...held]);
      expect(rig.manager.getInfo(threadId)?.queue).toBeUndefined();

      const shown = userMessagesIn(await transcript(rig.manager, threadId));
      for (const content of held) {
        const copies = shown.filter((m) => m.event.content === content);
        const original = copies.filter((m) => m.event.resendOfSeq === undefined);
        expect(original).toHaveLength(1);
        expect(copies.filter((m) => m.event.resendOfSeq !== undefined)).toEqual(
          resendsFirstMessage
            ? [
                {
                  seq: expect.any(Number),
                  event: expect.objectContaining({ resendOfSeq: original[0]?.seq }),
                },
              ]
            : [],
        );
      }
      await internals(rig.manager).persisted(threadId);
      expect(savedMeta(rig.localDir, threadId).afterUpdate).toBeUndefined();
    },
    45_000,
  );

  test.each([
    [
      'the user stopping the turn',
      (rig: HeldRig, threadId: string) => rig.manager.cancel(threadId),
    ],
    [
      'the unwatched-turn reaper',
      (rig: HeldRig, _threadId: string) => internals(rig.manager).sweep(),
    ],
  ])(
    '%s during the hold ends the turn and keeps the held messages',
    async (_name, stop) => {
      const rig = await heldRig({ unwatchedTurnCancelMs: 0 });
      const threadId = await rig.readyChat();
      await turnRunning(rig, threadId, 'WAIT running');
      rig.hold.start();
      rig.manager.sendPrompt(threadId, 'held one');
      rig.manager.sendPrompt(threadId, 'held two');

      stop(rig, threadId);
      await waitUntil(() => idleAndReady(rig.manager, threadId), 10_000, 'the turn to end');

      const ends = (await transcript(rig.manager, threadId))
        .map((e) => e.event)
        .filter((e) => e.kind === 'turn_ended');
      expect(ends.map((e) => e.stopReason)).toEqual(['cancelled']);
      expect(queued(rig.manager, threadId)).toEqual(['held one', 'held two']);
      expect(promptsSeen(rig.files)).toEqual(['WAIT running']);
    },
    30_000,
  );

  describe('Relaunch now', () => {
    const QUIET_DEADLINE_MS = 15_000;

    const savedEvents = (localDir: string, threadId: string): ThreadEvent[] =>
      readFileSync(join(localDir, 'threads', `${threadId}.ndjson`), 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as ThreadEvent);

    const cancelledTurnEnds = (events: readonly ThreadEvent[]): number[] =>
      events.flatMap((event, seq) =>
        event.kind === 'turn_ended' && event.stopReason === 'cancelled' ? [seq] : [],
      );

    async function stopRig(prompt: string): Promise<{
      rig: HeldRig;
      clock: ReturnType<typeof manualClock>;
      threadId: string;
    }> {
      const clock = manualClock();
      const rig = await heldRig({ updateHoldClock: clock });
      const threadId = await rig.readyChat();
      if (prompt.includes('WAIT')) await turnRunning(rig, threadId, prompt);
      else await toolRunning(rig, threadId, prompt);
      rig.hold.start();
      return { rig, clock, threadId };
    }

    async function expectCutOffSaved(rig: HeldRig, threadId: string): Promise<void> {
      const [cutOffAtSeq, ...others] = cancelledTurnEnds(savedEvents(rig.localDir, threadId));
      expect(others).toEqual([]);
      expect(cutOffAtSeq).toEqual(expect.any(Number));
      expect(savedMeta(rig.localDir, threadId).afterUpdate).toEqual({ cutOffAtSeq });
    }

    test('waits for a running tool to finish, then cancels the turn and records where it was cut off', async () => {
      const { rig, threadId } = await stopRig('TOOL go');

      const stopped = rig.manager.stopForUpdate(QUIET_DEADLINE_MS);
      expect(rig.manager.stopForUpdate(QUIET_DEADLINE_MS)).toBe(stopped);
      expect(internals(rig.manager).turnKind(threadId)).toBe('running');

      writeFileSync(rig.files.finishTool, 'done');
      await stopped;

      expect(readFileSync(rig.files.actions, 'utf8')).toBe('ran; cancelled-before-done=false\n');
      await expectCutOffSaved(rig, threadId);
      expect(rig.manager.getInfo(threadId)).toMatchObject({ status: 'ready', archived: false });
      expect(internals(rig.manager).child(threadId)).not.toBeNull();
    }, 30_000);

    test('cancels a turn whose tool never finishes once the deadline passes', async () => {
      const { rig, clock, threadId } = await stopRig('STUCK go');

      const stopped = rig.manager.stopForUpdate(QUIET_DEADLINE_MS);
      clock.advance(QUIET_DEADLINE_MS - 1);
      expect(internals(rig.manager).turnKind(threadId)).toBe('running');
      clock.advance(1);
      expect(internals(rig.manager).turnKind(threadId)).toBe('cancelling');

      await stopped;
      await expectCutOffSaved(rig, threadId);
    }, 30_000);

    test.each([
      ['a permission', 'ASK go'],
      ['a form question', 'FORM go'],
    ])(
      'cancels at once a turn that is waiting on %s',
      async (_waitingOn, prompt) => {
        const { rig, threadId } = await stopRig(prompt);
        await waitUntil(
          () => rig.manager.getInfo(threadId)?.status === 'awaiting_permission',
          10_000,
          'the request to the user',
        );

        const stopped = rig.manager.stopForUpdate(QUIET_DEADLINE_MS);
        expect(internals(rig.manager).turnKind(threadId)).toBe('cancelling');

        await stopped;
        await expectCutOffSaved(rig, threadId);
      },
      30_000,
    );

    test('a form question that arrives after the cancel does not hold up the stop', async () => {
      const { rig, threadId } = await stopRig('LATE go');

      await rig.manager.stopForUpdate(QUIET_DEADLINE_MS);

      await expectCutOffSaved(rig, threadId);
      const events = await transcript(rig.manager, threadId);
      expect(events.map((e) => e.event.kind)).not.toContain('elicitation_request');
    }, 30_000);

    test('waits out the deadline for a running tool while a parallel tool waits on a permission', async () => {
      const { rig, clock, threadId } = await stopRig('PARALLEL go');
      await waitUntil(
        () => internals(rig.manager).pendingPermissionCount(threadId) === 1,
        10_000,
        'the permission request',
      );
      const waiting = internals(rig.manager).turnKind(threadId);
      expect(waiting).not.toBe('cancelling');

      const stopped = rig.manager.stopForUpdate(QUIET_DEADLINE_MS);
      clock.advance(QUIET_DEADLINE_MS - 1);
      expect(internals(rig.manager).turnKind(threadId)).toBe(waiting);
      clock.advance(1);
      expect(internals(rig.manager).turnKind(threadId)).toBe('cancelling');

      await stopped;
      await expectCutOffSaved(rig, threadId);
    }, 30_000);

    test('answers a Codex tool approval still waiting for its tool report as cancelled', async () => {
      const localDir = tmp();
      writeRequestingAgentEntry(
        localDir,
        'codex-acp',
        `
  const response = await request('session/request_permission', {
    toolCall: { toolCallId: 'call-unreported', kind: 'execute', status: 'pending' },
    _meta: { is_mcp_tool_approval: true },
    options: [{ optionId: 'approved', name: 'Allow', kind: 'allow_once' }],
  });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer:' + response.outcome.outcome + ';' } });
  finishCancelled();
`,
      );
      const hold = fakeUpdateHold();
      const manager = makeManager(tmp(), localDir, {
        projectSkillSourceDir: null,
        updateHold: hold.signal,
        updateHoldClock: manualClock(),
      });
      await manager.init();
      const { threadId } = await manager.createThread({
        agent: { source: 'custom', id: 'codex-acp' },
      });
      await waitUntil(() => idleAndReady(manager, threadId), 15_000, 'a ready chat');
      const events: Collected = [];
      await manager.subscribe(threadId, 0, collect(events));
      manager.sendPrompt(threadId, 'call a tool');
      await waitUntil(
        () => internals(manager).toolReportWaits(threadId) === 1,
        10_000,
        'the approval to wait for its tool report',
      );
      hold.start();

      const stopped = manager.stopForUpdate(QUIET_DEADLINE_MS);
      expect(internals(manager).turnKind(threadId)).toBe('cancelling');

      const answers = (): string[] =>
        events.flatMap(({ event }) =>
          event.kind === 'session_update' &&
          event.update.sessionUpdate === 'agent_message_chunk' &&
          event.update.content.type === 'text'
            ? [event.update.content.text]
            : [],
        );
      await waitUntil(() => answers().length > 0, 10_000, "the agent's answer");
      await stopped;
      expect(answers()).toEqual(['answer:cancelled;']);
      expect(events.filter(({ event }) => event.kind === 'permission_request')).toEqual([]);
      expect(internals(manager).pendingPermissionCount(threadId)).toBe(0);
    }, 30_000);

    test('answers as cancelled a permission the agent asks for after the update cancelled its turn', async () => {
      const localDir = tmp();
      writeRequestingAgentEntry(
        localDir,
        'late-asker',
        `
  while (!cancelled) await new Promise((r) => setTimeout(r, 20));
  const response = await request('session/request_permission', {
    toolCall: { toolCallId: 'late-1', title: 'Write it', kind: 'edit' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
  });
  notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer:' + response.outcome.outcome + ';' } });
  finishCancelled();
`,
      );
      const hold = fakeUpdateHold();
      const manager = makeManager(tmp(), localDir, {
        projectSkillSourceDir: null,
        updateHold: hold.signal,
        updateHoldClock: manualClock(),
      });
      await manager.init();
      const { threadId } = await manager.createThread({
        agent: { source: 'custom', id: 'late-asker' },
      });
      await waitUntil(() => idleAndReady(manager, threadId), 15_000, 'a ready chat');
      const events: Collected = [];
      await manager.subscribe(threadId, 0, collect(events));
      manager.sendPrompt(threadId, 'work until cancelled');
      await waitUntil(
        () => internals(manager).turnKind(threadId) === 'running',
        10_000,
        'the turn to run',
      );
      hold.start();

      const stopped = manager.stopForUpdate(QUIET_DEADLINE_MS);

      const answers = (): string[] =>
        events.flatMap(({ event }) =>
          event.kind === 'session_update' &&
          event.update.sessionUpdate === 'agent_message_chunk' &&
          event.update.content.type === 'text'
            ? [event.update.content.text]
            : [],
        );
      await waitUntil(() => answers().length > 0, 10_000, "the agent's answer");
      await stopped;
      expect(answers()).toEqual(['answer:cancelled;']);
      expect(events.filter(({ event }) => event.kind === 'permission_request')).toEqual([]);
      expect(internals(manager).pendingPermissionCount(threadId)).toBe(0);
    }, 30_000);

    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'fails instead of finishing when the chats cannot be saved for the update',
      async () => {
        const { rig, threadId } = await stopRig('WAIT go');
        await internals(rig.manager).persisted(threadId);
        const threads = join(rig.localDir, 'threads');
        chmodSync(threads, 0o555);
        try {
          expect(() => writeFileSync(join(threads, 'probe'), '')).toThrow();

          await expect(rig.manager.stopForUpdate(QUIET_DEADLINE_MS)).rejects.toThrow();
        } finally {
          chmodSync(threads, 0o755);
        }
      },
      30_000,
    );

    test('cancels at once a turn with no tool running', async () => {
      const { rig, threadId } = await stopRig('WAIT go');

      await rig.manager.stopForUpdate(QUIET_DEADLINE_MS);

      await expectCutOffSaved(rig, threadId);
    }, 30_000);

    test('each update stop change of a chat is reported with what moved it, from where and to where', async () => {
      const lines: { obj: Record<string, unknown>; msg: string }[] = [];
      const rig = await heldRig({ updateHoldClock: manualClock(), log: capturingLog(lines) });
      const threadId = await rig.readyChat();
      await turnRunning(rig, threadId, 'WAIT go');
      rig.hold.start();

      await rig.manager.stopForUpdate(QUIET_DEADLINE_MS);

      const transitions = lines
        .filter((line) => line.obj.event === 'acp.update_stop.transition')
        .map((line) => line.obj);
      expect(transitions.map(({ from, to, trigger }) => `${from} -> ${to} on ${trigger}`)).toEqual([
        'none -> awaiting-quiet on stop-requested',
        'awaiting-quiet -> cancel-sent on cut-off',
        'cancel-sent -> none on turn-ended',
      ]);
      for (const transition of transitions) {
        expect(transition).toMatchObject({
          threadId,
          agentId: HOLD_AGENT,
          durationMs: expect.any(Number),
        });
      }
    }, 30_000);

    test('a second Relaunch after the first was called off cuts off and saves a turn started in between', async () => {
      const rig = await heldRig({ updateHoldClock: manualClock() });
      const threadId = await rig.readyChat();
      rig.hold.start();
      await rig.manager.stopForUpdate(QUIET_DEADLINE_MS);
      rig.hold.release();
      await internals(rig.manager).afterUpdateSettled();

      await turnRunning(rig, threadId, 'WAIT after the release');
      rig.hold.start();
      await rig.manager.stopForUpdate(QUIET_DEADLINE_MS);

      await expectCutOffSaved(rig, threadId);
    }, 30_000);

    test('does not record a cut-off when the user stops the turn first', async () => {
      const { rig, threadId } = await stopRig('STUCK go');

      const stopped = rig.manager.stopForUpdate(QUIET_DEADLINE_MS);
      rig.manager.cancel(threadId);
      await stopped;

      expect(cancelledTurnEnds(savedEvents(rig.localDir, threadId))).toHaveLength(1);
      expect(savedMeta(rig.localDir, threadId).afterUpdate).toBeUndefined();
    }, 30_000);

    test('leaves alone an idle chat that only has a background command running', async () => {
      const rig = await heldRig({ updateHoldClock: manualClock() });
      const threadId = await rig.readyChat();
      rig.manager.sendPrompt(threadId, 'BACKGROUND job');
      await waitUntil(
        () => promptsSeen(rig.files).length === 1 && idleAndReady(rig.manager, threadId),
        15_000,
        'the turn that leaves a command running',
      );
      rig.hold.start();

      await rig.manager.stopForUpdate(QUIET_DEADLINE_MS);

      expect(rig.manager.updateBlockers()).toEqual([
        { threadId, title: 'BACKGROUND job', why: 'background-command' },
      ]);
      expect(cancelledTurnEnds(savedEvents(rig.localDir, threadId))).toEqual([]);
      expect(savedMeta(rig.localDir, threadId).afterUpdate).toBeUndefined();
    }, 30_000);

    test('a turn that ignores the cancel is recorded as cut off when the app quits', async () => {
      const { rig, clock, threadId } = await stopRig('TOOL go');

      const stopped = rig.manager.stopForUpdate(0);
      clock.advance(0);
      expect(internals(rig.manager).turnKind(threadId)).toBe('cancelling');
      clock.advance(5_000);
      await stopped;
      expect(savedMeta(rig.localDir, threadId).afterUpdate).toBeUndefined();

      await rig.manager.destroy();

      await expectCutOffSaved(rig, threadId);
    }, 30_000);

    async function steeredBeforeTheHold(): Promise<{
      rig: HeldRig;
      clock: ReturnType<typeof manualClock>;
      threadId: string;
    }> {
      const clock = manualClock();
      const rig = await heldRig({ updateHoldClock: clock, steerStallMs: 600_000 });
      const threadId = await rig.readyChat();
      await toolRunning(rig, threadId, 'TOOL go');
      rig.manager.steerPrompt(threadId, 'do this instead');
      expect(internals(rig.manager).turnKind(threadId)).toBe('steering');
      rig.hold.start();
      return { rig, clock, threadId };
    }

    async function expectSteerHeldAfterRelaunch(
      afterRelaunch: HeldRig,
      threadId: string,
    ): Promise<void> {
      await internals(afterRelaunch.manager).afterUpdateSettled();

      expect(promptsSeen(afterRelaunch.files)).toEqual(['TOOL go']);
      expect(
        afterRelaunch.manager.takeHeldAfterUpdate(threadId, {}, 'take').map((m) => m.content),
      ).toEqual(['do this instead']);
    }

    test('a steer sent just before the hold, whose cancel the agent ignores, is held for the user after the relaunch', async () => {
      const { rig, clock, threadId } = await steeredBeforeTheHold();

      const stopped = rig.manager.stopForUpdate(0);
      clock.advance(0);
      clock.advance(5_000);
      await stopped;
      expect(
        savedMeta(rig.localDir, threadId).afterUpdate?.messages?.map((m) => m.content),
      ).toEqual(['do this instead']);

      await expectSteerHeldAfterRelaunch(await rig.relaunched(), threadId);
    }, 60_000);

    test('a steer sent just before the hold is held for the user when the app quits before the cancel grace ends', async () => {
      const { rig, clock, threadId } = await steeredBeforeTheHold();

      const stopped = rig.manager.stopForUpdate(0);
      clock.advance(0);

      await Promise.all([rig.manager.destroy(), stopped]);

      await expectSteerHeldAfterRelaunch(await rig.startNextManager(), threadId);
    }, 60_000);

    test.each([
      ['before', 0],
      ['after', 5_000],
    ])(
      'a turn whose cancel is answered after the relaunch is called off %s the grace ends carries on in place',
      async (_when, waited) => {
        const { rig, clock, threadId } = await stopRig('TOOL go');
        const stopped = rig.manager.stopForUpdate(0);
        clock.advance(0);
        expect(internals(rig.manager).turnKind(threadId)).toBe('cancelling');
        clock.advance(waited);

        rig.hold.release();
        await stopped;
        writeFileSync(rig.files.finishTool, 'done');

        await waitUntil(
          () => promptsSeen(rig.files).length >= 2 && idleAndReady(rig.manager, threadId),
          20_000,
          'the chat to carry on in place',
        );
        expect(promptsSeen(rig.files)).toEqual(['TOOL go', AFTER_UPDATE_NOTE]);
      },
      30_000,
    );

    test.each([
      ['before the grace ends', 0, 0],
      ['before the grace ends, then the grace runs out', 0, 5_000],
      ['after the grace ends', 5_000, 0],
    ])(
      'does not record a cut-off when the user stops the turn after the update cancelled it, %s',
      async (_when, waitedBefore, waitedAfter) => {
        const { rig, clock, threadId } = await stopRig('TOOL go');
        const stopped = rig.manager.stopForUpdate(0);
        clock.advance(0);
        expect(internals(rig.manager).turnKind(threadId)).toBe('cancelling');
        clock.advance(waitedBefore);

        rig.manager.cancel(threadId);
        clock.advance(waitedAfter);
        writeFileSync(rig.files.finishTool, 'done');
        await stopped;
        await waitUntil(() => idleAndReady(rig.manager, threadId), 20_000, 'the turn to end');
        await rig.manager.destroy();

        expect(cancelledTurnEnds(savedEvents(rig.localDir, threadId))).toHaveLength(1);
        expect(savedMeta(rig.localDir, threadId).afterUpdate).toBeUndefined();
      },
      30_000,
    );
  });

  describe('after the update', () => {
    const QUIET_DEADLINE_MS = 15_000;
    const kindsIn = (events: Collected): string[] => events.map((e) => e.event.kind);
    const sessionsOpened = (files: HoldFiles): string[] =>
      existsSync(files.sessions)
        ? readFileSync(files.sessions, 'utf8')
            .split('\n')
            .filter((line) => line !== '')
        : [];
    const showsTheNoteAsFromTheUser = (events: Collected): boolean =>
      events.some(
        ({ event }) =>
          (event.kind === 'user_message' ||
            (event.kind === 'session_update' &&
              event.update.sessionUpdate === 'user_message_chunk')) &&
          JSON.stringify(event).includes(AFTER_UPDATE_NOTE.slice(0, 40)),
      );

    async function cutOffChat(
      agent: Parameters<typeof writeHoldAgent>[1] = 'resume',
      held: readonly string[] = ['held one', 'held two'],
    ): Promise<{ rig: HeldRig; threadId: string }> {
      const rig = await heldRig({ updateHoldClock: manualClock() }, agent);
      const threadId = await rig.readyChat();
      await toolRunning(rig, threadId, 'TOOL go');
      rig.hold.start();
      for (const message of held) rig.manager.sendPrompt(threadId, message);
      const stopped = rig.manager.stopForUpdate(QUIET_DEADLINE_MS);
      writeFileSync(rig.files.finishTool, 'done');
      await stopped;
      return { rig, threadId };
    }

    async function expectContinuedOnce(
      rig: HeldRig,
      threadId: string,
      held: readonly string[],
    ): Promise<void> {
      await waitUntil(
        () =>
          promptsSeen(rig.files).length >= 2 + held.length && idleAndReady(rig.manager, threadId),
        20_000,
        'the chat to carry on and send what was held',
      );
      expect(promptsSeen(rig.files)).toEqual(['TOOL go', AFTER_UPDATE_NOTE, ...held]);
      expect(audiencesSeen(rig.files)).toEqual([
        [null],
        [['assistant']],
        ...held.map(() => [null]),
      ]);
      expect(readFileSync(rig.files.actions, 'utf8')).toBe('ran; cancelled-before-done=false\n');

      const events = await transcript(rig.manager, threadId);
      expect(kindsIn(events).filter((kind) => kind === 'continued_after_update')).toHaveLength(1);
      expect(userMessagesIn(events).map((m) => m.event.content)).toEqual(['TOOL go', ...held]);
      expect(showsTheNoteAsFromTheUser(events)).toBe(false);
      const kindsAfterCutOff = kindsIn(events)
        .slice(kindsIn(events).indexOf('turn_ended') + 1)
        .filter((kind) =>
          ['continued_after_update', 'turn_started', 'user_message', 'turn_ended'].includes(kind),
        );
      expect(kindsAfterCutOff).toEqual([
        'continued_after_update',
        'turn_started',
        'turn_ended',
        ...held.flatMap(() => ['user_message', 'turn_started', 'turn_ended']),
      ]);
      await internals(rig.manager).persisted(threadId);
      expect(savedMeta(rig.localDir, threadId).afterUpdate).toBeUndefined();
    }

    async function cutOffMidTool(
      held: readonly string[],
    ): Promise<{ rig: HeldRig; threadId: string }> {
      const clock = manualClock();
      const rig = await heldRig({ updateHoldClock: clock });
      const threadId = await rig.readyChat();
      await toolRunning(rig, threadId, 'STUCK go');
      rig.hold.start();
      for (const message of held) rig.manager.sendPrompt(threadId, message);
      const stopped = rig.manager.stopForUpdate(QUIET_DEADLINE_MS);
      clock.advance(QUIET_DEADLINE_MS);
      await stopped;
      return { rig, threadId };
    }

    async function sendDraft(rig: HeldRig, threadId: string, sentBefore: number): Promise<void> {
      const window = {};
      const [draft, ...others] = rig.manager.takeHeldAfterUpdate(threadId, window, 'take');
      if (draft === undefined) throw new Error('no held message to take');
      expect(others).toEqual([]);
      rig.manager.confirmHeldStaged(threadId, window, 'take');
      await rig.manager.resumeThread(threadId, draft.content);
      await waitUntil(
        () =>
          promptsSeen(rig.files).length >= sentBefore + 1 && idleAndReady(rig.manager, threadId),
        20_000,
        'the draft to be sent',
      );
    }

    test('a cut-off chat with nothing held carries on by itself after the relaunch, exactly once', async () => {
      const { rig, threadId } = await cutOffChat('resume', []);

      const afterRelaunch = await rig.relaunched();
      expect(afterRelaunch.manager.getInfo(threadId)?.archived).toBe(true);
      await expectContinuedOnce(afterRelaunch, threadId, []);
      expect(sessionsOpened(afterRelaunch.files)).toEqual(['session/resume']);

      const afterSecondRelaunch = await afterRelaunch.relaunched();
      await internals(afterSecondRelaunch.manager).afterUpdateSettled();
      expect(afterSecondRelaunch.manager.getInfo(threadId)?.archived).toBe(true);
      expect(promptsSeen(afterSecondRelaunch.files)).toHaveLength(2);
      expect(sessionsOpened(afterSecondRelaunch.files)).toEqual(['session/resume']);

      await afterSecondRelaunch.manager.destroy();
      const logPath = join(rig.localDir, 'threads', `${threadId}.ndjson`);
      const metaPath = join(rig.localDir, 'threads', `${threadId}.meta.json`);
      const lines = readFileSync(logPath, 'utf8')
        .split('\n')
        .filter((line) => line !== '');
      const saved = lines.map((line) => JSON.parse(line) as ThreadEvent);
      const cutOffAtSeq = saved.findIndex(
        (event) => event.kind === 'turn_ended' && event.stopReason === 'cancelled',
      );
      const continuedAtSeq = saved.findIndex((event) => event.kind === 'continued_after_update');
      expect(cutOffAtSeq).toBeGreaterThanOrEqual(0);
      expect(continuedAtSeq).toBeGreaterThan(cutOffAtSeq);
      writeFileSync(logPath, `${lines.slice(0, continuedAtSeq + 1).join('\n')}\n`);
      writeFileSync(
        metaPath,
        JSON.stringify({
          ...JSON.parse(readFileSync(metaPath, 'utf8')),
          afterUpdate: { cutOffAtSeq },
        }),
      );

      const afterCrashedContinue = await afterSecondRelaunch.relaunched();
      await internals(afterCrashedContinue.manager).afterUpdateSettled();
      const events = await transcript(afterCrashedContinue.manager, threadId);
      expect(kindsIn(events).filter((kind) => kind === 'continued_after_update')).toHaveLength(1);
      expect(promptsSeen(afterCrashedContinue.files)).toEqual(['TOOL go', AFTER_UPDATE_NOTE]);
      await internals(afterCrashedContinue.manager).persisted(threadId);
      expect(savedMeta(afterCrashedContinue.localDir, threadId).afterUpdate).toBeUndefined();
    }, 60_000);

    test('a cut-off chat is carried on by the app that holds for updates, not by a folder server reading the same chats', async () => {
      const { rig, threadId } = await cutOffChat('resume', []);
      await internals(rig.manager).persisted(threadId);

      const folderServer = makeManager(rig.contentDir, rig.localDir, {
        projectSkillSourceDir: null,
      });
      await folderServer.init();
      await internals(folderServer).afterUpdateSettled();
      expect(folderServer.getInfo(threadId)?.archived).toBe(true);
      expect(promptsSeen(rig.files)).toEqual(['TOOL go']);
      expect(savedMeta(rig.localDir, threadId).afterUpdate).toBeDefined();
      await folderServer.destroy();

      const afterRelaunch = await rig.relaunched();
      await expectContinuedOnce(afterRelaunch, threadId, []);
    }, 60_000);

    test('held messages of a cut-off chat wait for the user after the relaunch, and are taken exactly once', async () => {
      const { rig, threadId } = await cutOffChat();

      const afterRelaunch = await rig.relaunched();
      await internals(afterRelaunch.manager).afterUpdateSettled();

      expect(promptsSeen(afterRelaunch.files)).toEqual(['TOOL go']);
      expect(sessionsOpened(afterRelaunch.files)).toEqual([]);
      expect(afterRelaunch.manager.getInfo(threadId)).toMatchObject({
        archived: true,
        heldAfterUpdate: 2,
      });
      const events = await transcript(afterRelaunch.manager, threadId);
      expect(kindsIn(events)).not.toContain('continued_after_update');
      await internals(afterRelaunch.manager).persisted(threadId);
      expect(savedMeta(afterRelaunch.localDir, threadId).info).not.toHaveProperty(
        'heldAfterUpdate',
      );

      const window = {};
      const taken = afterRelaunch.manager.takeHeldAfterUpdate(threadId, window, 'take-1');
      expect(taken.map((m) => m.content)).toEqual(['held one', 'held two']);
      expect(afterRelaunch.manager.getInfo(threadId)?.heldAfterUpdate).toBeUndefined();
      expect(afterRelaunch.manager.takeHeldAfterUpdate(threadId, {}, 'take-2')).toEqual([]);
      await internals(afterRelaunch.manager).persisted(threadId);
      expect(
        savedMeta(afterRelaunch.localDir, threadId).afterUpdate?.messages?.map((m) => m.content),
      ).toEqual(['held one', 'held two']);
      afterRelaunch.manager.confirmHeldStaged(threadId, window, 'take-1');
      await internals(afterRelaunch.manager).persisted(threadId);
      expect(savedMeta(afterRelaunch.localDir, threadId).afterUpdate).toBeUndefined();
      expect(promptsSeen(afterRelaunch.files)).toEqual(['TOOL go']);
    }, 60_000);

    test('a message typed into a new, empty chat during the wait is given back to the user after the relaunch, not sent', async () => {
      const rig = await heldRig();
      const threadId = await rig.readyChat();
      rig.hold.start();
      rig.manager.sendPrompt(threadId, 'typed during the wait');

      const afterRelaunch = await rig.relaunched();
      await internals(afterRelaunch.manager).afterUpdateSettled();

      expect(promptsSeen(afterRelaunch.files)).toEqual([]);
      expect(afterRelaunch.manager.getInfo(threadId)?.heldAfterUpdate).toBe(1);
      expect(
        afterRelaunch.manager.takeHeldAfterUpdate(threadId, {}, 'take').map((m) => m.content),
      ).toEqual(['typed during the wait']);
    }, 60_000);

    test('quitting force-quits at once an agent that never answered the cancel', async () => {
      const clock = manualClock();
      const rig = await heldRig({ updateHoldClock: clock });
      const script = join(rig.localDir, `${HOLD_AGENT}.mjs`);
      writeFileSync(
        script,
        `process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1_500));\n${readFileSync(script, 'utf8')}`,
      );
      const threadId = await rig.readyChat();
      await toolRunning(rig, threadId, 'TOOL go');
      rig.hold.start();
      const stopped = rig.manager.stopForUpdate(0);
      clock.advance(0);
      clock.advance(5_000);
      await stopped;
      const agent = internals(rig.manager).child(threadId);

      await rig.manager.destroy();

      expect(agent?.signalCode).toBe('SIGKILL');
      expect(savedMeta(rig.localDir, threadId).afterUpdate).toBeDefined();
    }, 30_000);

    test.each([
      ['quits', (rig: HeldRig) => rig.relaunched()],
      ['is killed', (rig: HeldRig) => rig.startNextManager()],
    ])(
      'a new chat whose agent is still starting when Relaunch now stops the chats keeps its first message when the app %s',
      async (_how, relaunch) => {
        const rig = await heldRig();
        writeFileSync(
          join(rig.localDir, `${HOLD_AGENT}.mjs`),
          "process.stdin.on('end', () => process.exit(0)).resume();",
        );
        const attachments: AttachmentPart[] = [
          { kind: 'project-file', path: 'notes.md', name: 'notes.md' },
        ];
        const { threadId } = await rig.manager.createThread({
          agent: { source: 'custom', id: HOLD_AGENT },
          prompt: 'the first message',
          attachments,
        });
        rig.hold.start();
        await rig.manager.stopForUpdate(QUIET_DEADLINE_MS);

        const afterRelaunch = await relaunch(rig);
        await internals(afterRelaunch.manager).afterUpdateSettled();

        expect(afterRelaunch.manager.getInfo(threadId)?.heldAfterUpdate).toBe(1);
        expect(afterRelaunch.manager.takeHeldAfterUpdate(threadId, {}, 'take')).toMatchObject([
          { content: 'the first message', attachments },
        ]);
        await internals(afterRelaunch.manager).persisted(threadId);
      },
      60_000,
    );

    test('a new chat whose agent fails to start after Relaunch now stopped the chats keeps its first message', async () => {
      const rig = await heldRig();
      const fail = join(rig.localDir, 'fail-start');
      writeFileSync(
        join(rig.localDir, `${HOLD_AGENT}.mjs`),
        `import { existsSync } from 'node:fs';\nsetInterval(() => { if (existsSync(${JSON.stringify(fail)})) process.exit(1); }, 20);`,
      );
      const { threadId } = await rig.manager.createThread({
        agent: { source: 'custom', id: HOLD_AGENT },
        prompt: 'the first message',
      });
      rig.hold.start();
      await rig.manager.stopForUpdate(QUIET_DEADLINE_MS);
      writeFileSync(fail, '');
      await waitUntil(
        () => ['error', 'exited'].includes(rig.manager.getInfo(threadId)?.status ?? ''),
        15_000,
        'the start to fail',
      );

      const afterRelaunch = await rig.relaunched();
      await internals(afterRelaunch.manager).afterUpdateSettled();

      expect(
        afterRelaunch.manager.takeHeldAfterUpdate(threadId, {}, 'take').map((m) => m.content),
      ).toEqual(['the first message']);
      await internals(afterRelaunch.manager).persisted(threadId);
    }, 60_000);

    test('a first message dropped at sign-in while the chats are being stopped stays unsent when the relaunch is called off', async () => {
      const rig = await heldRig();
      const start = join(rig.localDir, 'start');
      const journal = join(rig.localDir, 'signed-in-prompts.jsonl');
      writeAuthenticatingAgentEntry(rig.localDir, HOLD_AGENT, journal);
      const agentPath = join(rig.localDir, `${HOLD_AGENT}.mjs`);
      writeFileSync(
        agentPath,
        `import { existsSync } from 'node:fs';\nwhile (!existsSync(${JSON.stringify(start)})) await new Promise((r) => setTimeout(r, 20));\n${readFileSync(agentPath, 'utf8')}`,
      );
      const { threadId } = await rig.manager.createThread({
        agent: { source: 'custom', id: HOLD_AGENT },
        prompt: 'the first message',
      });
      rig.hold.start();
      await rig.manager.stopForUpdate(QUIET_DEADLINE_MS);
      writeFileSync(start, '');
      await waitUntil(
        () => rig.manager.getInfo(threadId)?.status === 'auth_required',
        15_000,
        'the sign-in request',
      );

      rig.hold.release();
      await internals(rig.manager).afterUpdateSettled();
      await rig.manager.authenticateThread(threadId, 'test_login');
      rig.manager.sendPrompt(threadId, 'typed after signing in');
      await waitUntil(
        () =>
          existsSync(journal) &&
          readFileSync(journal, 'utf8').includes('typed after signing in') &&
          idleAndReady(rig.manager, threadId),
        15_000,
        'the message typed after signing in to be answered',
      );

      expect(
        readFileSync(journal, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as string),
      ).toEqual(['typed after signing in']);
    }, 60_000);

    test('a message whose reopen failed in front of the user during the wait does not come back after the relaunch', async () => {
      const rig = await heldRig(undefined, 'never-again');
      const threadId = await rig.readyChat();
      rig.manager.sendPrompt(threadId, 'before the update');
      await waitUntil(
        () => promptsSeen(rig.files).length === 1 && idleAndReady(rig.manager, threadId),
        10_000,
        'the first turn',
      );
      await rig.manager.closeThread(threadId);
      rig.hold.start();
      await expect(rig.manager.resumeThread(threadId, 'typed on reopening')).rejects.toMatchObject({
        code: 'resume-unsupported',
      });

      const afterRelaunch = await rig.relaunched();
      await internals(afterRelaunch.manager).afterUpdateSettled();
      expect(afterRelaunch.manager.getInfo(threadId)?.heldAfterUpdate).toBeUndefined();
    }, 60_000);

    test('the first message sent after a relaunch that cut a tool off mid-run asks the agent to check that tool first', async () => {
      const { rig, threadId } = await cutOffMidTool(['held one']);
      await internals(rig.manager).persisted(threadId);
      expect(savedMeta(rig.localDir, threadId).afterUpdate).toMatchObject({ midTool: true });

      const afterRelaunch = await rig.relaunched();
      await internals(afterRelaunch.manager).afterUpdateSettled();
      expect(promptsSeen(afterRelaunch.files)).toEqual(['STUCK go']);
      expect(afterRelaunch.manager.getInfo(threadId)?.heldAfterUpdate).toBe(1);

      await sendDraft(afterRelaunch, threadId, 1);

      expect(promptsSeen(afterRelaunch.files)).toEqual(['STUCK go', 'held one']);
      expect(notesSeen(afterRelaunch.files).at(-1)).toEqual([AFTER_UPDATE_CHECK_NOTE]);
      expect(audiencesSeen(afterRelaunch.files).at(-1)).toEqual([['assistant'], null]);
      const events = await transcript(afterRelaunch.manager, threadId);
      expect(userMessagesIn(events).map((m) => m.event.content)).toEqual(['STUCK go', 'held one']);
      expect(kindsIn(events)).not.toContain('continued_after_update');
      await internals(afterRelaunch.manager).persisted(threadId);
      expect(savedMeta(afterRelaunch.localDir, threadId).afterUpdate).toBeUndefined();
    }, 60_000);

    test('the first message sent after a relaunch that stopped the chat at a quiet moment carries no check', async () => {
      const { rig, threadId } = await cutOffChat('resume', ['held one']);

      const afterRelaunch = await rig.relaunched();
      await internals(afterRelaunch.manager).afterUpdateSettled();
      await sendDraft(afterRelaunch, threadId, 1);

      expect(promptsSeen(afterRelaunch.files)).toEqual(['TOOL go', 'held one']);
      expect(notesSeen(afterRelaunch.files).at(-1)).toEqual([]);
      expect(audiencesSeen(afterRelaunch.files).at(-1)).toEqual([null]);
    }, 60_000);

    test('a cut-off chat whose resume fails after the relaunch is not tried again at the next start', async () => {
      const { rig, threadId } = await cutOffChat('resume', []);
      const agents = join(rig.localDir, 'acp-agents.json');
      const working = readFileSync(agents, 'utf8');
      writeFileSync(
        agents,
        JSON.stringify([
          { id: HOLD_AGENT, name: 'Hold Agent', command: join(rig.localDir, 'no-such-agent') },
        ]),
      );

      const afterRelaunch = await rig.relaunched();
      await internals(afterRelaunch.manager).afterUpdateSettled();
      await internals(afterRelaunch.manager).persisted(threadId);
      expect(afterRelaunch.manager.getInfo(threadId)?.archived).toBe(true);
      expect(savedMeta(afterRelaunch.localDir, threadId).afterUpdate).toBeUndefined();

      writeFileSync(agents, working);
      const afterSecondRelaunch = await afterRelaunch.relaunched();
      await internals(afterSecondRelaunch.manager).afterUpdateSettled();

      expect(sessionsOpened(afterSecondRelaunch.files)).toEqual([]);
      expect(promptsSeen(afterSecondRelaunch.files)).toEqual(['TOOL go']);
      expect(afterSecondRelaunch.manager.getInfo(threadId)?.archived).toBe(true);
    }, 60_000);

    test('a chat the app closes during the wait still sends its held messages when the relaunch is called off', async () => {
      const rig = await heldRig();
      const threadId = await rig.readyChat();
      rig.manager.sendPrompt(threadId, 'before the update');
      await waitUntil(
        () => promptsSeen(rig.files).length === 1 && idleAndReady(rig.manager, threadId),
        10_000,
        'the first turn',
      );
      rig.hold.start();
      rig.manager.sendPrompt(threadId, 'typed during the wait');
      await rig.manager.closeThread(threadId);

      rig.hold.release();
      await waitUntil(
        () => promptsSeen(rig.files).length >= 2 && idleAndReady(rig.manager, threadId),
        20_000,
        'the held message to be sent',
      );

      expect(promptsSeen(rig.files)).toEqual(['before the update', 'typed during the wait']);
      expect(sessionsOpened(rig.files)).toEqual(['session/resume']);
    }, 60_000);

    test('a chat the user closes during the wait stays closed when the relaunch is called off, with its held message kept as a draft', async () => {
      const rig = await heldRig();
      const threadId = await rig.readyChat();
      rig.manager.sendPrompt(threadId, 'before the update');
      await waitUntil(
        () => promptsSeen(rig.files).length === 1 && idleAndReady(rig.manager, threadId),
        10_000,
        'the first turn',
      );
      rig.hold.start();
      rig.manager.sendPrompt(threadId, 'typed during the wait');
      await rig.manager.closeThread(threadId, { byUser: true });

      rig.hold.release();
      await internals(rig.manager).afterUpdateSettled();
      await internals(rig.manager).persisted(threadId);

      expect(rig.manager.getInfo(threadId)?.archived).toBe(true);
      expect(rig.manager.getInfo(threadId)?.heldAfterUpdate).toBe(1);
      expect(sessionsOpened(rig.files)).toEqual([]);
      expect(promptsSeen(rig.files)).toEqual(['before the update']);
      expect(rig.manager.takeHeldAfterUpdate(threadId, {}, 'take').map((m) => m.content)).toEqual([
        'typed during the wait',
      ]);
    }, 60_000);

    test('a running chat the user closes while the update stops agents stays closed after the relaunch', async () => {
      const rig = await heldRig({ updateHoldClock: manualClock() });
      const threadId = await rig.readyChat();
      await toolRunning(rig, threadId, 'TOOL go');
      rig.hold.start();
      const stopped = rig.manager.stopForUpdate(QUIET_DEADLINE_MS);
      await rig.manager.closeThread(threadId, { byUser: true });
      await stopped;
      await internals(rig.manager).persisted(threadId);

      const afterRelaunch = await rig.relaunched();
      await internals(afterRelaunch.manager).afterUpdateSettled();

      expect(afterRelaunch.manager.getInfo(threadId)?.archived).toBe(true);
      expect(sessionsOpened(afterRelaunch.files)).toEqual([]);
      expect(promptsSeen(afterRelaunch.files)).toEqual(['TOOL go']);
      const events = await transcript(afterRelaunch.manager, threadId);
      expect(kindsIn(events)).not.toContain('continued_after_update');
    }, 60_000);

    test('a running chat the user closes while the update stops agents stays closed when the relaunch is called off', async () => {
      const rig = await heldRig({ updateHoldClock: manualClock() });
      const threadId = await rig.readyChat();
      await toolRunning(rig, threadId, 'TOOL go');
      rig.hold.start();
      const stopped = rig.manager.stopForUpdate(QUIET_DEADLINE_MS);
      await rig.manager.closeThread(threadId, { byUser: true });
      await stopped;

      rig.hold.release();
      await internals(rig.manager).afterUpdateSettled();
      await internals(rig.manager).persisted(threadId);

      expect(rig.manager.getInfo(threadId)?.archived).toBe(true);
      expect(sessionsOpened(rig.files)).toEqual([]);
      expect(promptsSeen(rig.files)).toEqual(['TOOL go']);
      expect(savedMeta(rig.localDir, threadId).afterUpdate).toBeUndefined();
    }, 60_000);

    test('a closed attachment chat the agent refuses to resume after the wait keeps the attachment paths out of the logs', async () => {
      const contentDir = realpathSync(tmp());
      const localDir = tmp();
      const globalDir = realpathSync(tmp());
      const draftId = crypto.randomUUID();
      const directory = join(globalDir, 'uploads', draftId);
      const nonce = 'private-attachment-nonce.pdf';
      writeResumableAgentEntry(localDir, 'refused-resume', {
        FAKE_CAPS: 'resume,directories',
        FAKE_SESSION_ERROR_METHOD: 'session/resume',
        FAKE_SESSION_ERROR: `cannot use ${join(directory, nonce)}`,
      });
      const hold = fakeUpdateHold();
      const manager = makeManager(contentDir, localDir, {
        globalDir,
        log: fileSinkLogger('after-update-privacy', localDir),
        projectSkillSourceDir: null,
        updateHold: hold.signal,
      });
      await manager.init();
      const { threadId } = await manager.createThread({
        agent: { source: 'custom', id: 'refused-resume' },
        attachmentDraftId: draftId,
        prompt: 'keep thread',
      });
      await waitUntil(() => idleAndReady(manager, threadId), 15_000, 'the first turn');
      hold.start();
      manager.sendPrompt(threadId, 'typed during the wait');
      await manager.closeThread(threadId);

      hold.release();
      await internals(manager).afterUpdateSettled();

      const logPath = logsCurrentPath(localDir);
      const dropped = 'could not be resumed; it stays closed';
      await waitUntil(
        () =>
          existsSync(logPath) &&
          readFileSync(logPath, 'utf8')
            .split('\n')
            .slice(0, -1)
            .some((line) => line.includes(threadId) && line.includes(dropped)),
        5_000,
        'the dropped after-update work to be logged',
      );
      const text = readFileSync(logPath, 'utf8');
      expect(text).not.toContain(nonce);
      expect(text).not.toContain(directory);
      expect(manager.getInfo(threadId)?.archived).toBe(true);
    }, 60_000);

    test('a chat closed during the wait that the agent refuses to resume gives its held message back to the user', async () => {
      const contentDir = tmp();
      const localDir = tmp();
      writeResumableAgentEntry(localDir, 'refused-resume', {
        FAKE_CAPS: 'resume',
        FAKE_SESSION_ERROR_METHOD: 'session/resume',
        FAKE_SESSION_ERROR: 'no such session',
      });
      const hold = fakeUpdateHold();
      const manager = makeManager(contentDir, localDir, {
        projectSkillSourceDir: null,
        updateHold: hold.signal,
      });
      await manager.init();
      const { threadId } = await manager.createThread({
        agent: { source: 'custom', id: 'refused-resume' },
        prompt: 'keep thread',
      });
      await waitUntil(() => idleAndReady(manager, threadId), 15_000, 'the first turn');
      hold.start();
      manager.sendPrompt(threadId, 'typed during the wait');
      await manager.closeThread(threadId);

      hold.release();
      await internals(manager).afterUpdateSettled();
      await internals(manager).persisted(threadId);

      expect(manager.getInfo(threadId)?.archived).toBe(true);
      expect(manager.getInfo(threadId)?.heldAfterUpdate).toBe(1);
      expect(savedMeta(localDir, threadId).afterUpdate?.messages?.map((m) => m.content)).toEqual([
        'typed during the wait',
      ]);
      expect(manager.takeHeldAfterUpdate(threadId, {}, 'take').map((m) => m.content)).toEqual([
        'typed during the wait',
      ]);
    }, 60_000);

    test('a chat closed during the wait that the user starts reopening as the relaunch is called off sends its held message', async () => {
      const rig = await heldRig();
      const threadId = await rig.readyChat();
      rig.manager.sendPrompt(threadId, 'before the update');
      await waitUntil(
        () => promptsSeen(rig.files).length === 1 && idleAndReady(rig.manager, threadId),
        10_000,
        'the first turn',
      );
      rig.hold.start();
      rig.manager.sendPrompt(threadId, 'typed during the wait');
      await rig.manager.closeThread(threadId);

      const reopened = rig.manager.resumeThread(threadId);
      expect(rig.manager.getInfo(threadId)?.archived).toBe(true);
      rig.hold.release();
      await internals(rig.manager).afterUpdateSettled();
      await reopened;
      await waitUntil(
        () => promptsSeen(rig.files).length >= 2 && idleAndReady(rig.manager, threadId),
        20_000,
        'the held message to be sent',
      );

      expect(promptsSeen(rig.files)).toEqual(['before the update', 'typed during the wait']);
      expect(sessionsOpened(rig.files)).toEqual(['session/resume']);
    }, 60_000);

    test('a chat the user is reopening when the relaunch is called off sends its held message once it has reopened', async () => {
      let reopening: { reached: () => void; go: Promise<void> } | null = null;
      const rig = await heldRig({
        onThreadCreate: async (_agent, _threadId, resumedFrom) => {
          if (resumedFrom !== undefined && reopening !== null) {
            reopening.reached();
            await reopening.go;
          }
          return undefined;
        },
      });
      const threadId = await rig.readyChat();
      rig.manager.sendPrompt(threadId, 'before the update');
      await waitUntil(
        () => promptsSeen(rig.files).length === 1 && idleAndReady(rig.manager, threadId),
        10_000,
        'the first turn',
      );
      rig.hold.start();
      rig.manager.sendPrompt(threadId, 'typed during the wait');
      await rig.manager.closeThread(threadId);

      const reached = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      reopening = { reached: reached.resolve, go: go.promise };
      const reopened = rig.manager.resumeThread(threadId);
      await reached.promise;
      expect(rig.manager.getInfo(threadId)?.archived).toBe(false);
      rig.hold.release();
      await internals(rig.manager).afterUpdateSettled();
      go.resolve();
      await reopened;
      await waitUntil(
        () => promptsSeen(rig.files).length >= 2 && idleAndReady(rig.manager, threadId),
        20_000,
        'the held message to be sent',
      );

      expect(promptsSeen(rig.files)).toEqual(['before the update', 'typed during the wait']);
      expect(sessionsOpened(rig.files)).toEqual(['session/resume']);
    }, 60_000);

    test.for(['kept', 'discarded'] as const)(
      'a closed chat waiting for room sends its held messages once the user closes a live chat that is %s',
      { timeout: 60_000 },
      async (closing) => {
        const rig = await heldRig({ maxThreads: 2 });
        const owing = await rig.readyChat();
        rig.manager.sendPrompt(owing, 'before the update');
        await waitUntil(
          () => promptsSeen(rig.files).length === 1 && idleAndReady(rig.manager, owing),
          10_000,
          'the first turn',
        );
        const other = await rig.readyChat();
        if (closing === 'kept') {
          rig.manager.sendPrompt(other, 'so the chat is kept');
          await waitUntil(
            () => promptsSeen(rig.files).length === 2 && idleAndReady(rig.manager, other),
            10_000,
            'the other chat to finish its turn',
          );
        }
        rig.hold.start();
        rig.manager.sendPrompt(owing, 'typed during the wait');
        await rig.manager.closeThread(owing);
        await rig.readyChat();
        await expect(
          rig.manager.createThread({ agent: { source: 'custom', id: HOLD_AGENT } }),
        ).rejects.toMatchObject({ code: 'capacity' });

        rig.hold.release();
        await rig.manager.closeThread(other);

        await waitUntil(
          () =>
            promptsSeen(rig.files).includes('typed during the wait') &&
            idleAndReady(rig.manager, owing),
          20_000,
          'the held message to be sent',
        );
        expect(rig.manager.getInfo(owing)?.archived).toBe(false);
        expect(promptsSeen(rig.files).at(-1)).toBe('typed during the wait');
        expect(sessionsOpened(rig.files)).toEqual(['session/resume']);
        if (closing === 'kept') expect(rig.manager.getInfo(other)?.archived).toBe(true);
        else expect(rig.manager.getInfo(other)).toBeUndefined();
      },
    );

    test('a cut-off chat carries on in place when the relaunch is called off', async () => {
      const { rig, threadId } = await cutOffChat();

      rig.hold.release();

      await expectContinuedOnce(rig, threadId, ['held one', 'held two']);
      expect(sessionsOpened(rig.files)).toEqual([]);
    }, 60_000);

    test.each([
      ['exits on', 'exitOnNote'],
      ['rejects', 'rejectNote'],
    ] as const)(
      'held messages are handed back to the user when the agent %s the note after the relaunch is called off',
      async (_how, file) => {
        const { rig, threadId } = await cutOffChat();
        writeFileSync(rig.files[file], '');

        rig.hold.release();

        await waitUntil(
          () => {
            const status = rig.manager.getInfo(threadId)?.status;
            return status === 'exited' || status === 'error';
          },
          20_000,
          'the note turn to be lost',
        );
        await internals(rig.manager).afterUpdateSettled();
        expect(promptsSeen(rig.files)).toEqual(['TOOL go', AFTER_UPDATE_NOTE]);
        expect(rig.manager.getInfo(threadId)?.queue).toBeUndefined();
        expect(rig.manager.getInfo(threadId)?.heldAfterUpdate).toBe(2);
        await internals(rig.manager).persisted(threadId);
        expect(
          savedMeta(rig.localDir, threadId).afterUpdate?.messages?.map((m) => m.content),
        ).toEqual(['held one', 'held two']);
        expect(rig.manager.takeHeldAfterUpdate(threadId, {}, 'take').map((m) => m.content)).toEqual(
          ['held one', 'held two'],
        );
      },
      60_000,
    );

    test('a cut-off chat the user reopens with a message of their own gets that message, no note, and keeps the held one for the user', async () => {
      const { rig, threadId } = await cutOffChat('resume', ['held one']);

      const afterRelaunch = await rig.relaunched('holding');
      const reopened = afterRelaunch.manager.resumeThread(threadId, 'my own message');
      afterRelaunch.hold.release();
      await reopened;
      await waitUntil(
        () =>
          promptsSeen(afterRelaunch.files).length >= 2 &&
          idleAndReady(afterRelaunch.manager, threadId),
        20_000,
        'the message to be sent',
      );
      await internals(afterRelaunch.manager).afterUpdateSettled();

      expect(promptsSeen(afterRelaunch.files)).toEqual(['TOOL go', 'my own message']);
      expect(afterRelaunch.manager.getInfo(threadId)?.heldAfterUpdate).toBe(1);
      const events = await transcript(afterRelaunch.manager, threadId);
      expect(kindsIn(events)).not.toContain('continued_after_update');
      await internals(afterRelaunch.manager).persisted(threadId);
      expect(
        savedMeta(afterRelaunch.localDir, threadId).afterUpdate?.messages?.map((m) => m.content),
      ).toEqual(['held one']);
    }, 60_000);

    test('a chat the user reopens without a message carries on the same way', async () => {
      const { rig, threadId } = await cutOffChat('resume', []);

      const afterRelaunch = await rig.relaunched('holding');
      await afterRelaunch.manager.resumeThread(threadId);
      await waitUntil(() => idleAndReady(afterRelaunch.manager, threadId), 15_000, 'reopened');
      expect(promptsSeen(afterRelaunch.files)).toEqual(['TOOL go']);
      afterRelaunch.hold.release();

      await expectContinuedOnce(afterRelaunch, threadId, []);
    }, 60_000);

    test('a cut-off chat whose transcript cannot be read does not keep the next one from carrying on', async () => {
      const rig = await heldRig({ updateHoldClock: manualClock() });
      const chats = [await rig.readyChat(), await rig.readyChat()];
      for (const threadId of chats) await turnRunning(rig, threadId, `WAIT ${threadId}`);
      rig.hold.start();
      await rig.manager.stopForUpdate(QUIET_DEADLINE_MS);

      const afterRelaunch = await rig.relaunched('holding');
      for (const threadId of chats) await afterRelaunch.manager.resumeThread(threadId);
      await waitUntil(
        () => chats.every((threadId) => idleAndReady(afterRelaunch.manager, threadId)),
        15_000,
        'both chats reopened',
      );
      const [unreadable, readable] = afterRelaunch.manager
        .listThreads()
        .map((info) => info.threadId)
        .filter((threadId) => chats.includes(threadId));
      if (unreadable === undefined || readable === undefined) throw new Error('both chats listed');
      await internals(afterRelaunch.manager).persisted(unreadable);
      const unreadableLog = join(afterRelaunch.localDir, 'threads', `${unreadable}.ndjson`);
      rmSync(unreadableLog);
      mkdirSync(unreadableLog);

      afterRelaunch.hold.release();
      await internals(afterRelaunch.manager).afterUpdateSettled();

      await waitUntil(
        () => promptsSeen(afterRelaunch.files).includes(AFTER_UPDATE_NOTE),
        20_000,
        'the readable chat to carry on',
      );
      const events = await transcript(afterRelaunch.manager, readable);
      expect(kindsIn(events)).toContain('continued_after_update');
    }, 60_000);

    test('the agent is told to carry on only after the chat has saved that it carried on', async () => {
      const { rig, threadId } = await cutOffChat('resume', []);
      const afterRelaunch = await rig.relaunched('holding');
      const eventsPath = join(afterRelaunch.localDir, 'threads', `${threadId}.ndjson`);
      const savedCarriedOn = (): boolean =>
        readFileSync(eventsPath, 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .some((line) => (JSON.parse(line) as ThreadEvent).kind === 'continued_after_update');
      expect(savedCarriedOn()).toBe(false);
      const manager = afterRelaunch.manager as unknown as {
        dispatchPrompt: (t: unknown, message: { content: string }, ...rest: unknown[]) => void;
      };
      const dispatchPrompt = manager.dispatchPrompt.bind(manager);
      const savedWhenNoteSent: boolean[] = [];
      manager.dispatchPrompt = (t, message, ...rest) => {
        if (message.content === AFTER_UPDATE_NOTE) savedWhenNoteSent.push(savedCarriedOn());
        dispatchPrompt(t, message, ...rest);
      };

      afterRelaunch.hold.release();

      await expectContinuedOnce(afterRelaunch, threadId, []);
      expect(savedWhenNoteSent).toEqual([true]);
    }, 60_000);

    test('an agent that cannot resume its session leaves the chat closed and drops what was owed', async () => {
      const { rig, threadId } = await cutOffChat('never-again', []);

      const afterRelaunch = await rig.relaunched();
      await internals(afterRelaunch.manager).afterUpdateSettled();
      await internals(afterRelaunch.manager).persisted(threadId);

      expect(afterRelaunch.manager.getInfo(threadId)?.archived).toBe(true);
      expect(savedMeta(afterRelaunch.localDir, threadId).afterUpdate).toBeUndefined();
      expect(promptsSeen(afterRelaunch.files)).toEqual(['TOOL go']);
    }, 60_000);

    test('a session replay that repeats the note as a user message does not show it in the chat', async () => {
      const { rig, threadId } = await cutOffChat('load', []);
      const afterRelaunch = await rig.relaunched();
      await expectContinuedOnce(afterRelaunch, threadId, []);
      await afterRelaunch.manager.closeThread(threadId);

      await afterRelaunch.manager.resumeThread(threadId);
      await waitUntil(() => idleAndReady(afterRelaunch.manager, threadId), 15_000, 'reopened');

      expect(sessionsOpened(afterRelaunch.files)).toEqual(['session/load', 'session/load']);
      expect(showsTheNoteAsFromTheUser(await transcript(afterRelaunch.manager, threadId))).toBe(
        false,
      );
    }, 60_000);

    test('every cut-off chat carries on when more were cut off than are reopened at once', async () => {
      const rig = await heldRig({ updateHoldClock: manualClock() });
      const chats = [await rig.readyChat(), await rig.readyChat(), await rig.readyChat()];
      for (const [i, threadId] of chats.entries()) await turnRunning(rig, threadId, `WAIT ${i}`);
      rig.hold.start();
      await rig.manager.stopForUpdate(QUIET_DEADLINE_MS);

      const afterRelaunch = await rig.relaunched();
      await waitUntil(
        () => promptsSeen(afterRelaunch.files).length >= 6,
        30_000,
        'all three chats to carry on',
      );

      expect(promptsSeen(afterRelaunch.files).slice(3)).toEqual([
        AFTER_UPDATE_NOTE,
        AFTER_UPDATE_NOTE,
        AFTER_UPDATE_NOTE,
      ]);
      for (const threadId of chats) {
        const events = await transcript(afterRelaunch.manager, threadId);
        expect(kindsIn(events).filter((kind) => kind === 'continued_after_update')).toHaveLength(1);
      }
    }, 90_000);
  });

  test('live chats show that the update holds them until the release, and the flag is never saved', async () => {
    const rig = await heldRig();
    const live = await rig.readyChat();
    const closed = await rig.readyChat();
    rig.manager.sendPrompt(closed, 'so the chat is kept');
    await waitUntil(
      () => promptsSeen(rig.files).length === 1 && idleAndReady(rig.manager, closed),
      10_000,
      'the first turn',
    );
    await rig.manager.closeThread(closed);
    const frames: ThreadServerFrame[] = [];
    await rig.manager.subscribe(live, 0, (frame) => frames.push(frame));
    const lastInfo = (): ThreadInfo | undefined =>
      frames.flatMap((frame) => (frame.op === 'info' ? [frame.info] : [])).at(-1);

    rig.hold.start();

    expect(rig.manager.getInfo(live)?.heldForUpdate).toBe(true);
    expect(lastInfo()?.heldForUpdate).toBe(true);
    expect(rig.manager.getInfo(closed)?.heldForUpdate).toBeUndefined();
    await internals(rig.manager).persisted(live);
    expect(savedMeta(rig.localDir, live).info).not.toHaveProperty('heldForUpdate');

    rig.hold.release();

    expect(rig.manager.getInfo(live)?.heldForUpdate).toBeUndefined();
    expect(lastInfo()).toBeDefined();
    expect(lastInfo()?.heldForUpdate).toBeUndefined();
  }, 45_000);

  test('reports each chat that keeps the app from relaunching, and why', async () => {
    const rig = await heldRig();
    const idle = await rig.readyChat();
    const working = await rig.readyChat();
    const asking = await rig.readyChat();
    const questioning = await rig.readyChat();
    const background = await rig.readyChat();
    expect(rig.manager.updateBlockers()).toEqual([]);

    await turnRunning(rig, working, 'WAIT working');
    rig.manager.sendPrompt(asking, 'ASK first');
    rig.manager.sendPrompt(questioning, 'FORM first');
    rig.manager.sendPrompt(background, 'BACKGROUND job');
    rig.manager.sendPrompt(idle, 'quick');
    await waitUntil(
      () =>
        internals(rig.manager).pendingPermissionCount(asking) === 1 &&
        rig.manager.getInfo(questioning)?.status === 'awaiting_permission' &&
        promptsSeen(rig.files).length === 5 &&
        idleAndReady(rig.manager, background) &&
        idleAndReady(rig.manager, idle),
      15_000,
      'each chat to reach its state',
    );
    rig.hold.start();
    rig.manager.sendPrompt(idle, 'held, and a queue alone never blocks');

    const byThread = new Map(rig.manager.updateBlockers().map((b) => [b.threadId, b]));
    expect(byThread.get(working)).toEqual({
      threadId: working,
      title: 'WAIT working',
      why: 'working',
    });
    expect(byThread.get(asking)?.why).toBe('needs-you');
    expect(byThread.get(questioning)?.why).toBe('needs-you');
    expect(byThread.get(background)?.why).toBe('background-command');
    expect(byThread.has(idle)).toBe(false);
    expect(byThread.size).toBe(4);

    await rig.manager.closeThread(background);
    expect(rig.manager.updateBlockers().map((b) => b.threadId)).not.toContain(background);
  }, 45_000);

  type Blockers = ReturnType<AcpThreadManager['updateBlockers']>;

  test('a chat whose Try again succeeds during the hold stops blocking the relaunch in the last change the host hears', async () => {
    const localDir = tmp();
    const marker = join(tmp(), 'installed');
    writeMarkerGatedAgentEntry(localDir, 'gated-hold', marker);
    const hold = fakeUpdateHold();
    let lastHeard: Blockers | null = null;
    const manager: AcpThreadManager = makeManager(tmp(), localDir, {
      projectSkillSourceDir: null,
      updateHold: hold.signal,
      onThreadsChanged: () => {
        lastHeard = manager.updateBlockers();
      },
    });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'gated-hold' } });
    await waitUntil(
      () => manager.getInfo(info.threadId)?.status === 'error',
      15_000,
      'the first start to fail',
    );
    hold.start();
    writeFileSync(marker, '');

    expect((await manager.retryThread(info.threadId)).status).toBe('ready');

    expect(manager.updateBlockers()).toEqual([]);
    expect(lastHeard).toEqual([]);
  }, 45_000);

  test('a chat resumed during the hold stops blocking the relaunch in the last change the host hears', async () => {
    let lastHeard: Blockers | null = null;
    const rig = await heldRig({
      onThreadsChanged: () => {
        lastHeard = rig.manager.updateBlockers();
      },
    });
    const threadId = await rig.readyChat();
    rig.manager.sendPrompt(threadId, 'before the close');
    await waitUntil(
      () => promptsSeen(rig.files).length === 1 && idleAndReady(rig.manager, threadId),
      10_000,
      'the first turn',
    );
    await rig.manager.closeThread(threadId);
    rig.hold.start();

    await rig.manager.resumeThread(threadId);

    expect(idleAndReady(rig.manager, threadId)).toBe(true);
    expect(rig.manager.updateBlockers()).toEqual([]);
    expect(lastHeard).toEqual([]);
  }, 45_000);
});
