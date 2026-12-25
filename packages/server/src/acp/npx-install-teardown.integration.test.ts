import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';
import type {
  ThreadEvent,
  ThreadInfo,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { AgentSessionManager } from '../agent-sessions.ts';
import { getLogger, type PinoLogger } from '../logger.ts';
import { waitWithinTestBudget } from '../wait-within-test-budget.test-helper.ts';
import {
  type HeldInstallRegistry,
  withHeldInstallRegistry,
} from './held-install-registry.test-helper.ts';
import {
  NPM_PACKAGE_INSTALL_CEILING_MS,
  NPM_PACKAGE_INSTALL_PROGRESS_POLL_MS,
  NPM_PACKAGE_PROBE_PROGRESS_POLL_MS,
} from './launch.ts';
import {
  descendantsOf,
  entryOutcome,
  hasManifest,
  npxEntries,
  processEnded,
} from './npx-cache-entry.test-helper.ts';
import {
  DOWNLOAD_OBSERVED_MESSAGE,
  INSTALL_OBSERVED_MESSAGE,
  INSTALL_STOPPING_MESSAGE,
  InstallProgressLog,
  npmCli,
} from './package-acquisition.test-helper.ts';
import { AcpRegistry, type RegistryAgent } from './registry.ts';
import { AcpThreadManager } from './thread-manager.ts';

const log = getLogger('npx-install-teardown-test');

const WAIT = { timeoutMs: 60_000 };
const TARBALL_ARRIVES_AFTER_MS = 10_000;
const REGISTRY_AGENT_ID = 'held-install';

const sessionManager = {
  getSession: async () => {
    throw new Error('the held agent never uses client fs');
  },
  closeAllForAgent: async () => {},
} as unknown as AgentSessionManager;

function heldManager(held: HeldInstallRegistry, managerLog: PinoLogger = log): AcpThreadManager {
  const localDir = mkdtempSync(join(held.home, 'local-'));
  const contentDir = mkdtempSync(join(held.home, 'content-'));
  const agent: RegistryAgent = {
    id: REGISTRY_AGENT_ID,
    name: 'Held install agent',
    version: '1.0.0',
    distribution: { npx: { package: held.npmPackage } },
  };
  return new AcpThreadManager({
    attachmentSources: 'project',
    contentDir,
    localDir,
    globalDir: null,
    registry: new AcpRegistry({
      localDir,
      log: managerLog,
      fetchImpl: (async () => new Response(JSON.stringify({ agents: [agent] }))) as typeof fetch,
    }),
    sessionManager,
    isExcludedPath: () => false,
    isIgnoredPath: () => false,
    log: managerLog,
    resolveLoginShellPath: async () => null,
    projectSkillSourceDir: null,
  });
}

type InstallingThread = { threadId: string; dependencyRequests: number };

const SITES = [
  {
    site: 'a registry agent whose npx lacks npm',
    open: async (
      manager: AcpThreadManager,
      held: HeldInstallRegistry,
    ): Promise<InstallingThread> => {
      const npxOnly = join(held.home, 'npx-only-bin');
      mkdirSync(npxOnly);
      symlinkSync(npmCli('npx'), join(npxOnly, 'npx'));
      process.env.PATH = `${npxOnly}${delimiter}${process.env.PATH ?? ''}`;
      const info = await manager.createThread({
        agent: { source: 'registry', id: REGISTRY_AGENT_ID },
      });
      return { threadId: info.threadId, dependencyRequests: 1 };
    },
  },
  {
    site: 'a reopened agent whose cache was wiped',
    open: async (
      manager: AcpThreadManager,
      held: HeldInstallRegistry,
    ): Promise<InstallingThread> => {
      const first = await manager.createThread({
        agent: { source: 'registry', id: REGISTRY_AGENT_ID },
      });
      held.release('npm-dependency');
      await waitWithinTestBudget(
        'the first thread to install the agent and start it',
        () => {
          const status = manager.getInfo(first.threadId)?.status;
          if (status === 'error' || status === 'exited') {
            throw new Error(`the first thread settled as ${status}`);
          }
          return status === 'ready';
        },
        WAIT,
      );
      await manager.closeThread(first.threadId);
      const [installed] = npxEntries(held.home);
      expect(installed, 'the first thread left an installed npx cache entry').toBeDefined();
      expect(hasManifest(String(installed))).toBe(true);
      rmSync(join(held.home, 'npm-cache', '_npx'), { recursive: true, force: true });
      rmSync(join(held.home, 'npm-cache', '_cacache'), { recursive: true, force: true });
      held.rearm('npm-dependency');
      const second = await manager.createThread({
        agent: { source: 'registry', id: REGISTRY_AGENT_ID },
      });
      return { threadId: second.threadId, dependencyRequests: 2 };
    },
  },
] as const;

const TEARDOWNS = [
  {
    teardown: 'the thread is closed',
    run: (manager: AcpThreadManager, threadId: string) => manager.closeThread(threadId),
  },
  {
    teardown: 'the server shuts its threads down',
    run: (manager: AcpThreadManager) => manager.destroy(),
  },
] as const;

const CASES = SITES.flatMap((site) => TEARDOWNS.map((teardown) => ({ ...site, ...teardown })));

describe.skipIf(process.platform === 'win32')(
  'tearing down a thread whose agent child is still installing its npx package',
  () => {
    test.each(CASES)(
      'the npx cache entry ends complete or rolled back when $teardown while $site is installing',
      async ({ open, run }) => {
        expect(
          () => descendantsOf(process.pid),
          'this test reads the process table with ps',
        ).not.toThrow();
        await withHeldInstallRegistry(async (held) => {
          const agentName = held.npmPackage.slice(0, held.npmPackage.lastIndexOf('@'));
          const preexisting = new Set(descendantsOf(process.pid));
          const started = new Set<number>();
          const liveSinceStart = (): number[] => {
            const live = descendantsOf(process.pid).filter((pid) => !preexisting.has(pid));
            for (const pid of live) started.add(pid);
            return live;
          };
          const everyStartedProcessEnded = (): boolean =>
            liveSinceStart().length === 0 && [...started].every(processEnded);
          const manager = heldManager(held);
          const path = process.env.PATH;
          try {
            const { threadId, dependencyRequests } = await open(manager, held);
            await waitWithinTestBudget(
              'npm to request the held dependency tarball mid-install',
              () => {
                liveSinceStart();
                const status = manager.getInfo(threadId)?.status;
                if (status === 'error' || status === 'exited') {
                  throw new Error(`the thread settled as ${status} before npm reached the tarball`);
                }
                return held.requested('npm-dependency') === dependencyRequests;
              },
              WAIT,
            );
            const entries = npxEntries(held.home);
            expect(entries).toHaveLength(1);
            const entry = String(entries[0]);
            expect(hasManifest(entry), 'npm is still installing when the teardown begins').toBe(
              false,
            );

            let teardownSettled = false;
            const teardownStartedAt = Date.now();
            const teardown = run(manager, threadId);
            teardown.then(
              () => {
                teardownSettled = true;
              },
              () => {
                teardownSettled = true;
              },
            );
            await waitWithinTestBudget(
              'the teardown to settle or the held tarball to outlast every teardown grace',
              () => {
                liveSinceStart();
                return (
                  teardownSettled || Date.now() - teardownStartedAt >= TARBALL_ARRIVES_AFTER_MS
                );
              },
              { timeoutMs: TARBALL_ARRIVES_AFTER_MS + 5_000 },
            );
            held.release('npm-dependency');
            await teardown;
            await waitWithinTestBudget(
              'every process the thread started to exit',
              everyStartedProcessEnded,
              WAIT,
            );

            const outcome = entryOutcome(entry, agentName);
            expect(['complete', 'rolled-back'], JSON.stringify(outcome)).toContain(outcome.state);
          } finally {
            process.env.PATH = path;
            held.release('npm-dependency');
            await manager.destroy();
            await waitWithinTestBudget(
              'every process the test started to exit',
              everyStartedProcessEnded,
              WAIT,
            );
          }
        });
      },
      150_000,
    );
  },
);

describe.skipIf(process.platform === 'win32')('an npx install that outlasts its bound', () => {
  test('fails the launch once the install stops making progress, removes the partial npx cache entry npm created where libnpmexec keys it, and lets the next thread install afresh and start the agent', async () => {
    expect(
      () => descendantsOf(process.pid),
      'this test reads the process table with ps',
    ).not.toThrow();
    await withHeldInstallRegistry(async (held) => {
      const agentName = held.npmPackage.slice(0, held.npmPackage.lastIndexOf('@'));
      const preexisting = new Set(descendantsOf(process.pid));
      const startedSinceTest = (): number[] =>
        descendantsOf(process.pid).filter((pid) => !preexisting.has(pid));
      const installProcesses = new Set<number>();
      const liveInstallProcesses = (): number[] => {
        const live = startedSinceTest();
        for (const pid of live) installProcesses.add(pid);
        return live;
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const installLog = new InstallProgressLog('npx-install-bound-teardown-test');
      const manager = heldManager(held, installLog);
      const statusOf = (threadId: string) => manager.getInfo(threadId)?.status;
      try {
        const first = await manager.createThread({
          agent: { source: 'registry', id: REGISTRY_AGENT_ID },
        });
        const events: ThreadEvent[] = [];
        await manager.subscribe(first.threadId, 0, (frame: ThreadServerFrame) => {
          if (frame.op === 'event') events.push(frame.event);
          else if (frame.op === 'events') events.push(...frame.events);
        });
        await waitWithinTestBudget(
          'npm to request the held dependency tarball mid-install',
          () => {
            liveInstallProcesses();
            const status = statusOf(first.threadId);
            if (status === 'error' || status === 'exited') {
              throw new Error(`the thread settled as ${status} before npm reached the tarball`);
            }
            return held.requested('npm-dependency') === 1;
          },
          WAIT,
        );
        expect(
          liveInstallProcesses().length,
          'the process listing did not see the running npm install',
        ).toBeGreaterThan(0);
        const stalledEntries = npxEntries(held.home);
        expect(stalledEntries).toHaveLength(1);
        const stalledEntry = String(stalledEntries[0]);
        expect(
          entryOutcome(stalledEntry, agentName).state,
          'npm is still installing when the bound expires',
        ).not.toBe('complete');

        const stopping = (): boolean => installLog.count(INSTALL_STOPPING_MESSAGE) > 0;
        const pollsToCeiling =
          NPM_PACKAGE_INSTALL_CEILING_MS / NPM_PACKAGE_INSTALL_PROGRESS_POLL_MS;
        for (let poll = 1; poll <= pollsToCeiling && !stopping(); poll += 1) {
          const observed = installLog.count(INSTALL_OBSERVED_MESSAGE);
          await vi.advanceTimersByTimeAsync(NPM_PACKAGE_INSTALL_PROGRESS_POLL_MS);
          await waitWithinTestBudget(
            `progress check ${poll} to finish`,
            () => installLog.count(INSTALL_OBSERVED_MESSAGE) > observed || stopping(),
            WAIT,
          );
        }
        const failure = (): Extract<ThreadEvent, { kind: 'status' }> | undefined =>
          events.findLast(
            (e): e is Extract<ThreadEvent, { kind: 'status' }> =>
              e.kind === 'status' && e.status === 'error',
          );
        await waitWithinTestBudget(
          'the stalled install to fail the launch',
          () => failure() !== undefined,
          WAIT,
        );
        expect(failure()?.detail).toContain(
          `Installing ${held.npmPackage} made no progress for 10 minutes.`,
        );
        expect(failure()?.failure).toMatchObject({ reason: 'connect', installReason: 'timed-out' });
        await waitWithinTestBudget(
          'every process of the stopped install to exit',
          () => liveInstallProcesses().length === 0 && [...installProcesses].every(processEnded),
          WAIT,
        );
        expect(
          existsSync(stalledEntry),
          'the stopped install left its partial npx cache entry behind',
        ).toBe(false);

        held.release('npm-dependency');
        const second = await manager.createThread({
          agent: { source: 'registry', id: REGISTRY_AGENT_ID },
        });
        await waitWithinTestBudget(
          'the next thread to install the agent and start it',
          () => {
            const status = statusOf(second.threadId);
            if (status === 'error' || status === 'exited') {
              throw new Error(`the next thread settled as ${status}`);
            }
            return status === 'ready';
          },
          WAIT,
        );
        expect(held.requested('npm-dependency'), 'the next thread installed afresh').toBe(2);
        expect(entryOutcome(stalledEntry, agentName).state).toBe('complete');
      } finally {
        held.release('npm-dependency');
        await manager.destroy();
        await waitWithinTestBudget(
          'every process the test started to exit',
          () => startedSinceTest().length === 0,
          WAIT,
        );
      }
    });
  }, 240_000);
});

describe.skipIf(process.platform === 'win32')(
  'an agent download that outlasts the time the app waits for an answer',
  () => {
    const until = (
      manager: AcpThreadManager,
      threadId: string,
      wanted: ThreadInfo['status'],
    ): Promise<void> =>
      waitWithinTestBudget(
        `the chat to be ${wanted}`,
        () => manager.getInfo(threadId)?.status === wanted,
        WAIT,
      );

    const failedStart = async (
      manager: AcpThreadManager,
      held: HeldInstallRegistry,
    ): Promise<string> => {
      held.answerCorrupted('npm-package', true);
      const { threadId } = await manager.createThread({
        agent: { source: 'registry', id: REGISTRY_AGENT_ID },
      });
      await until(manager, threadId, 'error');
      held.answerCorrupted('npm-package', false);
      return threadId;
    };

    const savedChatWithoutItsAgent = async (
      manager: AcpThreadManager,
      held: HeldInstallRegistry,
    ): Promise<string> => {
      const { threadId } = await manager.createThread({
        agent: { source: 'registry', id: REGISTRY_AGENT_ID },
        prompt: 'hello',
      });
      await until(manager, threadId, 'ready');
      await manager.closeThread(threadId);
      for (const dir of ['_npx', '_cacache'])
        rmSync(join(held.home, 'npm-cache', dir), { recursive: true, force: true });
      return threadId;
    };

    const downloadedBytes = (held: HeldInstallRegistry): number => {
      const dir = join(held.home, 'npm-cache', '_cacache', 'tmp');
      if (!existsSync(dir)) return 0;
      return readdirSync(dir).reduce((total, file) => total + statSync(join(dir, file)).size, 0);
    };

    test.each([
      {
        way: 'Try again',
        chat: failedStart,
        start: (manager: AcpThreadManager, threadId: string) => manager.retryThread(threadId),
        refusal: 'spawn-failed',
      },
      {
        way: 'a resume',
        chat: savedChatWithoutItsAgent,
        start: (manager: AcpThreadManager, threadId: string) => manager.resumeThread(threadId),
        refusal: 'install-failed',
      },
    ])(
      'reads as an install that takes long after $way, and the next one joins the download and starts the agent',
      async ({ chat, start, refusal }) => {
        await withHeldInstallRegistry(async (held) => {
          const preexisting = new Set(descendantsOf(process.pid));
          held.release('npm-dependency');
          vi.useFakeTimers({
            toFake: ['setTimeout', 'clearTimeout', 'performance'],
            shouldAdvanceTime: true,
          });
          onTestFinished(() => {
            vi.useRealTimers();
          });
          const downloadLog = new InstallProgressLog('npx-download-window-test');
          const manager = heldManager(held, downloadLog);
          try {
            const threadId = await chat(manager, held);
            const events: ThreadEvent[] = [];
            await manager.subscribe(threadId, 0, (frame: ThreadServerFrame) => {
              if (frame.op === 'event') events.push(frame.event);
              else if (frame.op === 'events') events.push(...frame.events);
            });
            held.rearm('npm-package');
            const requestedBefore = held.requested('npm-package');

            const shownBefore = events.length;
            const failureShown = () =>
              events.slice(shownBefore).findLast((e) => e.kind === 'status' && e.failure);
            let answered = false;
            const first = start(manager, threadId)
              .then(
                () => null,
                (err: unknown) => err,
              )
              .finally(() => {
                answered = true;
              });
            await waitWithinTestBudget(
              'npm to request the agent package',
              () => held.requested('npm-package') === requestedBefore + 1,
              WAIT,
            );
            while (!answered) {
              const arrived = downloadedBytes(held);
              held.sendPart('npm-package');
              await waitWithinTestBudget(
                'npm to store the part that arrived',
                () => downloadedBytes(held) > arrived || answered,
                WAIT,
              );
              const observed = downloadLog.count(DOWNLOAD_OBSERVED_MESSAGE);
              await vi.advanceTimersByTimeAsync(NPM_PACKAGE_PROBE_PROGRESS_POLL_MS);
              await waitWithinTestBudget(
                'the progress check to finish',
                () => downloadLog.count(DOWNLOAD_OBSERVED_MESSAGE) > observed || answered,
                WAIT,
              );
            }
            expect(await first).toMatchObject({ code: refusal });
            await waitWithinTestBudget(
              'the chat to show why it did not start',
              () => failureShown() !== undefined,
              WAIT,
            );
            expect(failureShown()).toMatchObject({
              failure: {
                reason: 'connect',
                installReason: 'still-installing',
                agentMessage:
                  'The installation continues in the background. Try again in a moment.',
              },
            });

            const next = start(manager, threadId);
            await until(manager, threadId, 'installing');
            held.release('npm-package');
            expect(await next).toMatchObject({ status: 'ready' });
            expect(
              held.requested('npm-package'),
              'both tries together downloaded the agent package once',
            ).toBe(requestedBefore + 1);
          } finally {
            held.release('npm-package');
            await manager.destroy();
            await waitWithinTestBudget(
              'every process the test started to exit',
              () => descendantsOf(process.pid).every((pid) => preexisting.has(pid)),
              WAIT,
            );
          }
        });
      },
      150_000,
    );
  },
);
